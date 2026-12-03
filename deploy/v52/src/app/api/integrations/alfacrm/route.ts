import { readAtlasSchoolOnly, sourceCustomerAllowed } from '../../../../lib/atlas-school-source';
/* eslint-disable @next/next/no-assign-module-variable */
import { env } from "cloudflare:workers";
import { educationConditionKey, permitsEnrollment } from '../../../../lib/education-conditions';
import { schoolSchedule } from '../../../../lib/school-schedule-data';
import { buildDiaryDirectory, type DirectoryClass } from '../../../../lib/diary-directory';
import { customerPolicy, previewCustomers, resolveCustomerStatuses, compareCustomerProjections } from "../../../../lib/alfacrm-customer-policy";
import { buildIdentityIndex, serializeIdentityMutation } from "../../../../lib/entity-identity";
import { readIdentityIndex, refreshIdentityProjections, identityHasAccessBindings } from "../../../../lib/entity-identity-db";
import {
  ensureCoreTables,
  readIntegrationCredential,
  saveIntegrationCredential,
} from "../../../../db";
import { canAccessAssignedIntegration } from "../../../../lib/integrations";
import { canAccessModule } from "../../../../lib/access-policy";
import {
  getAuthenticatedRequestContext,
  verifyAuthenticatedRequestCsrf,
} from "../../../../lib/production-auth";
import { hasTrustedMutationOrigin } from "../../../../lib/request-security";
import { scopedAlfaRows, auditAlfaBranchRows, alfaBranchDisposition, ALFA_SCOPE_CONTRACT, newAlfaAutosync, resumeAlfaAutosync, advanceAlfaAutosync, authenticateAlfaAutosync, type AlfaAutosync } from "../../../../lib/alfacrm-import";

const CONNECTION_ID = "INT-T-ALFACRM";
const STATE_KEY = "alfacrm_connector:v1";
const CREDENTIAL_SCOPE = "ARTHELLO";
const CREDENTIAL_KIND = "ALFACRM-V2";
const CREDENTIAL_STATE_KEY = `integration_credential:v2:${encodeURIComponent(CONNECTION_ID)}:${encodeURIComponent(CREDENTIAL_SCOPE)}:${encodeURIComponent(CREDENTIAL_KIND)}`;
const PAGE_SIZE = 500;
const MIN_REQUEST_INTERVAL_MS = 240;
const REQUEST_TIMEOUT_MS = 30_000;
const SUBSCRIPTION_CHUNK_SIZE = 15;
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const SUBSCRIPTION_PREVIEW_TTL_MS = 6 * 60 * 60 * 1000;
const editors = new Set(["OWNER", "DIRECTOR", "REPRESENTATIVE", "INTEGRATIONS"]);
const ALFACRM_IMPORT_ENABLED_VALUES = new Set(["1", "true", "yes"]);
const IMPORT_BLOCKED_MESSAGE = "Импорт ожидает завершения проверки данных и подтверждения замены ранее раскрытого ключа AlfaCRM. Подключение и предпросмотр доступны.";
// The documented monetary source is Customer.balance, not CustomerTariff.balance.
const SUBSCRIPTION_SOURCE_CONTRACT = "customer-balance-v2";
const CUSTOMER_POLICY_CONTRACT = 'customer-status-dictionary-v1';
const FINANCE_DIRECTION_UNVERIFIED_MESSAGE = "Сырые движения AlfaCRM сохранены. Для денежных проводок требуется подтверждённое сопоставление типов платежей с поступлением и списанием; ID типа и знак суммы сами по себе направление не подтверждают.";
const moduleOrder = ["families", "staff", "groups", "lessons", "subscriptions", "finance"] as const;
type ModuleKey = typeof moduleOrder[number];
type JsonRecord = Record<string, unknown>;

type RemoteBranch = { id: string; name: string };
type LocalBranch = { id: string; name: string };
type LegacyDraft = { remoteBranchId: string; localBranchId: string; startDate: string; dataScopes: string[] };
type ModuleState = {
  previewDeferredCustomer?: { key: string; hash: string };
  deferredCustomer?: { key: string; hash: string };
  scopeContract?: string;
  customerPolicyContract?: string;
  status: "not_started" | "previewed" | "importing" | "imported" | "error";
  previewCount: number;
  importedCount: number;
  subscriptionCount?: number;
  lastPreviewAt: string;
  lastImportAt: string;
  previewToken: string;
  previewSignature: string;
  dateFrom: string;
  dateTo: string;
  cursor: number;
  customerSignature?: string;
  note: string;
};
type AlfaState = {
  autosync?: AlfaAutosync;
  version: 1;
  connected: boolean;
  endpoint: string;
  emailMasked: string;
  hasAppKey: boolean;
  connectedAt: string;
  lastCheckedAt: string;
  remoteBranches: RemoteBranch[];
  branchMappings: Record<string, string>;
  educationRouting?: Record<string, string>;
  modules: Record<ModuleKey, ModuleState>;
  legacyDraft?: LegacyDraft;
};
type Credentials = { email: string; apiKey: string; appKey: string };
type AlfaSession = Credentials & { endpoint: string; token: string };
type FetchedRecord = { remoteBranchId: string; item: JsonRecord; statusName?: string | null };
type RequestContext = NonNullable<Awaited<ReturnType<typeof getAuthenticatedRequestContext>>>;
type ImportContext = RequestContext | { scheduler: true; actor: string };
type RuntimeFetcher = { fetch: (request: Request) => Promise<Response> };

let requestTail: Promise<void> = Promise.resolve();

let lastRequestStartedAt = 0;

export async function GET(request: Request) {
  const context = await requireContext(request, false);
  if (context instanceof Response) return context;
  try {
    await ensureCoreTables();
    await ensureAlfaTables();
    const [state, branches, credentialRow] = await Promise.all([
      readState(),
      readLocalBranches(),
      env.DB.prepare("SELECT 1 AS present FROM system_runtime_state WHERE state_key=?")
        .bind(CREDENTIAL_STATE_KEY).first<{ present: number }>(),
    ]);
    const credentialStored = credentialRow?.present === 1;
    const requestedAudit = new URL(request.url).searchParams.get('scopeAudit') === '1';
    if (requestedAudit && !canonicalOwner(context)) return privateJson({ error: 'Сверка всех филиалов доступна собственнику' }, 403);
    return privateJson({
      state: publicState({ ...state, connected: state.connected && credentialStored }),
      localBranches: branches,
      credentialStored,
      importEnabled: alfaCrmImportEnabled(),
      importBlockedReason: alfaCrmImportEnabled() ? "" : IMPORT_BLOCKED_MESSAGE,
      canManage: editors.has(context.apiRole),
      canManageCredentials: canonicalOwner(context),
      autosyncAvailable: Boolean(alfaAutosyncSecret()) && alfaCrmImportEnabled(),
      direction: "AlfaCRM → ArtHello OS",
      ...(requestedAudit ? { scopeAudit: await storedScopeAudit() } : {}),
      boundary: "Первичная загрузка выполняется только по выбранным филиалам и модулям. Обратная запись в AlfaCRM отключена.",
    });
  } catch (error) {
    return privateJson({ error: safeError(error) }, 503);
  }
}

export async function POST(request: Request) {
  if (request.headers.has('x-arthello-alfa-autosync')) {
    if (!await authenticateAlfaAutosync(request, alfaAutosyncSecret())) return privateJson({ error: 'Запуск отклонён' }, 403);
    try {
      await ensureCoreTables();
      await ensureAlfaTables();
      return await serializeMutation(runAlfaAutosyncTick);
    } catch {
      console.error('alfacrm.autosync_tick_failed');
      return privateJson({ outcome: 'error' }, 503);
    }
  }
  const context = await requireContext(request, true);
  if (context instanceof Response) return context;
  if (!editors.has(context.apiRole)) return privateJson({ error: "Нет прав на настройку AlfaCRM" }, 403);
  try {
    await ensureCoreTables();
    await ensureAlfaTables();
    const body = await request.json() as Record<string, unknown>;
    return await serializeMutation(async () => {
    const action = clean(body.action, 60);
    if (action === 'setAutosync') return configureAlfaAutosync(context, body);
    if (['previewModule', 'importModule'].includes(action) && (await readState()).autosync?.enabled) {
      return privateJson({ error: 'Перед ручной загрузкой остановите автоматическое обновление.' }, 409);
    }
    if (["connect", "disconnect", "saveBranchMappings"].includes(action) && !canonicalOwner(context)) {
      return privateJson({ error: "Ключи и общее сопоставление филиалов изменяет только собственник" }, 403);
    }
    if (action === "connect") return connect(context, body);
    if (action === "refreshBranches") return refreshBranches(context);
    if (action === "saveBranchMappings") return saveBranchMappings(context, body);
    if (action === 'saveEducationRouting') return saveEducationRouting(context, body);
    if (action === 'previewEducationRouting') return previewEducationRouting(context);
    if (action === "previewModule") return previewModule(context, body);
    if (action === "previewCustomers") return previewCustomerPolicy(context);
    if (action === 'previewLegacyMigration') return legacyMigration(context, body, false);
    if (action === 'migrateLegacySources') return legacyMigration(context, body, true);
    if (action === 'previewDiaryDirectory' || action === 'applyDiaryDirectory') return syncDiaryDirectory(context, body, action === 'applyDiaryDirectory');
    if (action === 'readDiaryDirectoryOptions') return readDiaryDirectoryOptions(context, body);
    if (action === "importModule") {
      if (!alfaCrmImportEnabled()) return privateJson({ error: IMPORT_BLOCKED_MESSAGE }, 409);
      return importModule(context, body);
    }
    if (action === "disconnect") return disconnect(context);
    return privateJson({ error: "Неизвестное действие AlfaCRM" }, 400);
    });
  } catch (error) {
    console.error("alfacrm.staged_action_failed");
    return privateJson({ error: safeError(error) }, error instanceof AlfaApiError ? error.status : 500);
  }
}

async function previewCustomerPolicy(context: ImportContext) {
  // Read-only source report: no import token, cursor, raw rows or business records are changed.
  const state = await requireConnectedState();
  await assertMappedBranchAccess(context, state);
  const selected = mappedRemoteBranches(state);
  if (!selected.length) return privateJson({ error: 'Сначала сопоставьте филиалы' }, 409);
  const session = await storedSession(state);
  const rows = [];
  const schoolOnly = await readAtlasSchoolOnly(env.DB);
  let excludedLifecycle = 0;
  for (const branch of selected) {
    const dictionary = await fetchPaged(session, `${branch}/study-status/index`, {});
    const records = await fetchPaged(session, `${branch}/customer/index`, { is_study: 1, removed: 0, withGroups: true });
    for (const { record, statusName } of resolveCustomerStatuses(records, dictionary)) {
      if (!sourceCustomerAllowed(schoolOnly, branch, scalar(record.id))) continue;
      const disposition = alfaBranchDisposition('families', { remoteBranchId: branch, item: record });
      if (disposition === 'inactive') { excludedLifecycle++; continue; }
      rows.push({ id: String(record.id ?? ''), branch, status: statusName, localBranch: familyLocalBranch(state, branch, record),
        branchIds: disposition === 'unknown' ? undefined : (record.branch_ids as Array<string | number>).map(String) });
    }
  }
  const report = previewCustomers(rows, selected, { complete: true });
  const stored = await env.DB.prepare("SELECT id,status,metadata FROM entities WHERE entity_type='Семья' AND source_system='ALFACRM'").all<{id:string;status:string;metadata:string}>();
  const existing = (stored.results ?? []).flatMap(row => {
    let metadata: JsonRecord; try { metadata = JSON.parse(row.metadata) as JsonRecord; } catch { return []; }
    if (!sourceCustomerAllowed(schoolOnly, scalar(metadata.remoteBranchId), scalar(metadata.alfaCustomerId))) return [];
    return [{ id:row.id, status:row.status, remoteBranchId:scalar(metadata.remoteBranchId), customerId:scalar(metadata.alfaCustomerId), localBranchId:scalar(metadata.localBranchId), localArchive:metadata.localArchive===true }];
  });
  const comparison = rows.every(row => Array.isArray(row.branchIds)) && report.duplicates === 0
    ? compareCustomerProjections(rows, existing, selected, { complete: true }) : null;
  const sourceByKey = new Map(rows.map(row => [`${row.branch}:${row.id}`, row]));
  const archiveBreakdown = new Map<string, { branch: string; previousStatus: string; reason: string; count: number }>();
  for (const id of comparison?.archiveIds ?? []) {
    const storedRow = (stored.results ?? []).find(row => row.id === id);
    if (!storedRow) continue;
    let metadata: JsonRecord; try { metadata = JSON.parse(storedRow.metadata) as JsonRecord; } catch { continue; }
    const branch = scalar(metadata.remoteBranchId);
    const source = sourceByKey.get(`${branch}:${scalar(metadata.alfaCustomerId)}`);
    const reason = source?.branchIds?.includes(branch) && !customerPolicy(source.status).include
      ? 'Статус исключён из текущего списка' : 'Нет в актуальном составе филиала';
    const previousStatus = scalar(metadata.alfaStatusName) || 'Статус не подтверждён';
    const key = JSON.stringify([branch, previousStatus, reason]);
    const entry = archiveBreakdown.get(key) ?? { branch, previousStatus, reason, count: 0 };
    entry.count += 1;
    archiveBreakdown.set(key, entry);
  }
  return privateJson({ customerPreview: { ...report, excludedLifecycle,
    comparison, archiveBreakdown: [...archiveBreakdown.values()].sort((a, b) => b.count - a.count),
    observedAt: new Date().toISOString(),
    branchNames: Object.fromEntries(state.remoteBranches.map(branch => [branch.id, branch.name])),
    // Source statuses alone never authorize replacing the current OS graph.
    applicationReady: false,
  }, message: 'Сверка Альфы завершена. Карточки, связи и доступы ОС не изменены.' });
}

async function previewEducationRouting(context: RequestContext) {
  const state = await requireConnectedState();
  await assertMappedBranchAccess(context, state);
  const session = await storedSession(state);
  const groups = currentProjectionRows('groups', await fetchModuleRecords(session, 'groups', mappedRemoteBranches(state), { dateFrom: '', dateTo: '' }));
  return privateJson({ educationGroups: groups.map(({ remoteBranchId, item }) => ({ key: `${remoteBranchId}:${scalar(item.id)}`, sourceBranch: remoteBranchId, name: scalar(item.name), localBranch: state.educationRouting?.[`${remoteBranchId}:${scalar(item.id)}`] ?? state.branchMappings[remoteBranchId] })) });
}

async function saveEducationRouting(context: RequestContext, body: Record<string, unknown>) {
  if (!canonicalOwner(context)) return privateJson({ error: 'Разнесение учебных групп изменяет собственник' }, 403);
  const state = await requireConnectedState();
  await assertMappedBranchAccess(context, state);
  if (!body.routing || typeof body.routing !== 'object' || Array.isArray(body.routing)) return privateJson({ error: 'Укажите сопоставление групп' }, 400);
  const entries = Object.entries(body.routing as Record<string, unknown>);
  const branches = new Set(mappedRemoteBranches(state));
  const destinations = new Set(Object.values(state.branchMappings));
  if (entries.length > 500 || entries.some(([key, value]) => !/^[1-9]\d*:[1-9]\d*$/.test(key) || !branches.has(key.split(':')[0]) || typeof value !== 'string' || !destinations.has(value))) {
    return privateJson({ error: 'Группа и назначение должны принадлежать сопоставленным филиалам' }, 409);
  }
  const session = await storedSession(state);
  for (const branch of new Set(entries.map(([key]) => key.split(':')[0]))) {
    const groups = currentProjectionRows('groups', (await fetchPaged(session, `${branch}/group/index`, { removed: 0 })).map(item => ({ remoteBranchId: branch, item })));
    const ids = new Set(groups.map(row => String(row.item.id)));
    if (entries.some(([key]) => key.startsWith(`${branch}:`) && !ids.has(key.split(':')[1]))) return privateJson({ error: 'Исходная группа не подтверждена в филиале' }, 409);
  }
  const routing = Object.fromEntries(entries) as Record<string, string>;
  const modules = invalidatePreviews(state.modules);
  for (const key of ['families', 'groups'] as const) modules[key] = { ...modules[key], status: 'not_started', scopeContract: undefined };
  const next = { ...state, educationRouting: routing, modules, autosync: state.autosync ? { ...state.autosync, enabled: false, outcome: 'paused' as const } : undefined };
  await persistState(next);
  await env.DB.batch([env.DB.prepare("UPDATE integration_connections SET next_sync_at='' WHERE id=?").bind(CONNECTION_ID), auditStatement(context.actor, 'integration.alfacrm_education_routing_saved', { routing })]);
  return privateJson({ state: publicState(next), message: 'Разнесение групп сохранено. Выполните сверку и загрузку семей и групп.' });
}

function familyLocalBranch(state: AlfaState, remoteBranchId: string, item: JsonRecord) {
  const overrides = [...new Set(groupIds(item).map(id => state.educationRouting?.[`${remoteBranchId}:${id}`]).filter((id): id is string => Boolean(id)))];
  if (overrides.length > 1) throw new AlfaApiError('У клиента группы с разными назначениями филиала. Требуется сверка; карточки сохранены.', 409);
  return overrides[0] ?? state.branchMappings[remoteBranchId] ?? '';
}

function alfaAutosyncSecret() {
  return (env as unknown as { ALFACRM_AUTOSYNC_SECRET?: string }).ALFACRM_AUTOSYNC_SECRET ?? '';
}

async function alfaAutosyncScope(state: AlfaState) {
  const schoolOnly = await readAtlasSchoolOnly(env.DB);
  return hashText(JSON.stringify([ALFA_SCOPE_CONTRACT, CUSTOMER_POLICY_CONTRACT, schoolOnly?.customerIds ?? [], state.endpoint, Object.entries(state.branchMappings).sort(), Object.entries(state.educationRouting ?? {}).sort(), state.remoteBranches.map(b => b.id).sort()]));
}

async function storedScopeAudit() {
  const records = await env.DB.prepare(`SELECT c.module,c.remote_branch_id,o.payload,o.observed_at
    FROM alfacrm_current_records c JOIN alfacrm_raw_observations o ON o.id=c.observation_id
    WHERE c.module IN ('families','staff','groups') AND c.active=1`).all<{ module: string; remote_branch_id: string; payload: string; observed_at: string }>();
  const report: Record<string, unknown> = {};
  for (const module of ['families', 'staff', 'groups']) {
    const sourceRows = (records.results ?? []).filter(row => row.module === module);
    const rows = sourceRows.map(row => {
      let item: JsonRecord = {}; try { item = JSON.parse(row.payload) as JsonRecord; } catch { /* unknown evidence */ }
      return { remoteBranchId: row.remote_branch_id, item };
    });
    report[module] = { ...auditAlfaBranchRows(module, rows), lastObservedAt: sourceRows.map(r => r.observed_at).sort().at(-1) ?? '' };
  }
  const familyCounts = await env.DB.prepare("SELECT status,COUNT(*) AS count FROM entities WHERE entity_type='Семья' GROUP BY status").all<{ status: string; count: number }>();
  const lessonFacts = await env.DB.prepare(`SELECT remote_branch_id AS remoteBranchId,COUNT(*) AS sourceLessons,
    SUM(CASE WHEN json_array_length(group_ids)=0 THEN 1 ELSE 0 END) AS individualLessons,
    SUM(json_array_length(unresolved_group_ids)) AS unresolvedGroupLinks,
    SUM(CASE WHEN teacher_ids IS NULL THEN 1 ELSE 0 END) AS unknownTeacherLists,
    SUM(CASE WHEN scheduled_at IS NULL OR ends_at IS NULL THEN 1 ELSE 0 END) AS unknownTimes,
    MAX(observed_at) AS lastObservedAt FROM alfacrm_lesson_facts GROUP BY remote_branch_id`).all();
  const subscriptionFacts = await env.DB.prepare(`SELECT remote_branch_id AS remoteBranchId,
    SUM(source_present) AS sourceSubscriptions,COUNT(DISTINCT CASE WHEN source_present=1 THEN customer_id END) AS customersWithSubscriptions,
    SUM(CASE WHEN source_present=0 THEN 1 ELSE 0 END) AS historicalSubscriptions,
    SUM(CASE WHEN source_present=1 AND source_balance IS NULL THEN 1 ELSE 0 END) AS unknownSourceBalances,
    MIN(CASE WHEN source_present=1 THEN observed_at END) AS oldestObservedAt,MAX(observed_at) AS lastObservedAt
    FROM alfacrm_subscription_facts GROUP BY remote_branch_id`).all();
  return { source: 'Последние сохранённые ответы AlfaCRM', modules: report, familyCardsByStatus: familyCounts.results ?? [],
    lessonFacts: lessonFacts.results ?? [],
    subscriptionFacts: subscriptionFacts.results ?? [],
    note: 'Уникальные ID клиентов не равны уникальным семьям: несколько детей могут иметь одного представителя. Текущее состояние AlfaCRM подтверждается новой полной загрузкой.' };
}

async function configureAlfaAutosync(context: RequestContext, body: Record<string, unknown>) {
  if (!canonicalOwner(context)) return privateJson({ error: 'Автообновлением управляет собственник' }, 403);
  const state = await readState();
  if (body.enabled === false) {
    if (state.autosync) state.autosync = { ...state.autosync, enabled: false, outcome: 'paused' };
  } else {
    if (body.enabled !== true || !alfaAutosyncSecret() || !alfaCrmImportEnabled() || !state.connected) {
      return privateJson({ error: 'Автоматическое обновление ещё не подключено к серверу или импорт отключён' }, 409);
    }
    await assertMappedBranchAccess(context, state);
    if (!mappedRemoteBranches(state).length) return privateJson({ error: 'Сначала сопоставьте филиалы' }, 409);
    const modules = Array.isArray(body.modules) ? body.modules.filter((m): m is string => typeof m === 'string') : [];
    let schedule: AlfaAutosync;
    try { schedule = newAlfaAutosync(modules, await alfaAutosyncScope(state), Date.now()); }
    catch { return privateJson({ error: 'Выберите семьи, сотрудников и зависимые группы или остатки' }, 400); }
    if (schedule.modules.some(m => state.modules[m].status !== 'imported' || state.modules[m].scopeContract !== ALFA_SCOPE_CONTRACT)) {
      return privateJson({ error: 'Сначала повторите полную загрузку выбранных разделов с проверкой филиалов' }, 409);
    }
    if (schedule.modules.includes('families') && state.modules.families.customerPolicyContract !== CUSTOMER_POLICY_CONTRACT) {
      return privateJson({ error: 'Сначала выполните полную сверку клиентов по новым правилам статусов' }, 409);
    }
    if (body.resume === true) {
      try { schedule = resumeAlfaAutosync(state.autosync, modules, schedule.scope); }
      catch { return privateJson({ error: 'AUTOSYNC_RESUME_STATE_CHANGED' }, 409); }
    }
    state.autosync = schedule;
  }
  await persistState(state);
  await env.DB.batch([
    env.DB.prepare('UPDATE integration_connections SET next_sync_at=? WHERE id=?')
      .bind(state.autosync?.enabled ? new Date(state.autosync.nextAt).toISOString() : '', CONNECTION_ID),
    auditStatement(context.actor, 'integration.alfacrm_autosync_configured', {
    enabled: state.autosync?.enabled ?? false, modules: state.autosync?.modules ?? [],
  })]);
  return privateJson({ state: publicState(state), message: state.autosync?.enabled ? 'Автообновление включено' : 'Автообновление остановлено' });
}

// Single production worker; uses the same mutex as all manual connector mutations.
// The cursor, backoff and scope survive process restarts in the connector state.
async function runAlfaAutosyncTick() {
  const state = await readState();
  const schedule = state.autosync;
  if (!schedule?.enabled || !alfaCrmImportEnabled()) return privateJson({ outcome: 'disabled' });
  if (schedule.nextAt > Date.now()) return privateJson({ outcome: 'not_due' });
  const module = schedule.modules[schedule.index];
  let response: Response;
  try {
    if (!state.connected || schedule.scope !== await alfaAutosyncScope(state) || !module) {
      response = privateJson({ error: 'Источник или филиалы изменились. Повторите сверку.' }, 409);
    } else {
      const context: ImportContext = { scheduler: true, actor: 'SYSTEM:ALFACRM_AUTOSYNC' };
      const approved = module === 'families' ? state.modules.families.deferredCustomer : undefined;
      const deferMissingStatusBranch = approved?.key.split(':')[0];
      const financeState = state.modules.finance;
      let transitionDate = financeState.dateFrom;
      if (module === 'finance' && schedule.phase === 'preview' && financeState.dateTo) {
        const overlap = new Date(financeState.dateTo + 'T00:00:00Z');
        overlap.setUTCDate(overlap.getUTCDate() - 2);
        transitionDate = [transitionDate, overlap.toISOString().slice(0,10)].sort()[1];
      }
      const params = { module, ...(module === 'finance' ? {transitionDate} : {}), ...(deferMissingStatusBranch ? { deferMissingStatusBranch } : {}) };
      response = schedule.phase === 'preview'
        ? await previewModule(context, params)
        : await importModule(context, { ...params, previewToken: state.modules[module].previewToken });
    }
  } catch (error) {
    response = privateJson({}, error instanceof AlfaApiError ? error.status : 503);
  }
  const result = await response.json() as Record<string, unknown>;
  const next = advanceAlfaAutosync(schedule, { ...result, status: response.status }, Date.now());
  // Read again: the importer persists its module status/cursor independently.
  const latest = await readState();
  await persistState({ ...latest, autosync: next });
  await env.DB.batch([auditStatement('SYSTEM:ALFACRM_AUTOSYNC', 'integration.alfacrm_autosync_tick', {
    module, phase: schedule.phase, outcome: next.outcome, status: response.status,
    failures: next.failures, nextAt: next.nextAt,
  })]);
  await env.DB.prepare('UPDATE integration_connections SET next_sync_at=? WHERE id=?')
    .bind(next.enabled ? new Date(next.nextAt).toISOString() : '', CONNECTION_ID).run();
  return privateJson({ ran: true, outcome: next.outcome });
}

// The production runtime has a single worker. Serialize connector mutations so
// two tabs cannot consume the same preview/cursor or reconcile overlapping scopes.
async function serializeMutation<T>(action: () => Promise<T>): Promise<T> { return serializeIdentityMutation(action); }

async function requireContext(request: Request, mutation: boolean): Promise<RequestContext | Response> {
  if (mutation) {
    const publicOrigin = (env as unknown as { ARTHELLO_PUBLIC_ORIGIN?: string }).ARTHELLO_PUBLIC_ORIGIN?.trim() ?? "";
    if (!hasTrustedMutationOrigin(request, publicOrigin)) {
      return privateJson({ error: "Запрос отклонён: источник страницы не совпадает" }, 403);
    }
  }
  let context: RequestContext | null;
  try {
    context = await getAuthenticatedRequestContext(request);
  } catch {
    return privateJson({ error: "Сервис авторизации временно недоступен" }, 503);
  }
  if (!context) return privateJson({ error: "Требуется вход" }, 401);
  if (!canAccessModule({
    apiRole: context.apiRole,
    isSystemOwner: context.auth.user.isSystemOwner,
    canAccessMedical: context.auth.user.canAccessMedical,
    allowedModules: context.auth.user.allowedModules,
  }, "integrations")) return privateJson({ error: "Раздел интеграций не назначен этому пользователю" }, 403);
  await ensureCoreTables();
  const assignment = await env.DB.prepare("SELECT owner_entity_id FROM integration_connections WHERE id=?")
    .bind(CONNECTION_ID).first<{ owner_entity_id: string }>();
  if (!canAccessAssignedIntegration({ apiRole: context.apiRole, appUserId: context.appUserId,
    isSystemOwner: context.auth.user.isSystemOwner }, assignment?.owner_entity_id)) {
    return privateJson({ error: "Эта интеграция не назначена пользователю" }, 403);
  }
  if (mutation) {
    try {
      verifyAuthenticatedRequestCsrf(request, context);
    } catch {
      return privateJson({ error: "Защитная сессия устарела. Войдите заново." }, 403);
    }
  }
  return context;
}

async function connect(context: RequestContext, body: Record<string, unknown>) {
  const endpoint = normalizeEndpoint(body.endpoint);
  const previous = await readState();
  if (previous.endpoint && previous.endpoint !== endpoint) {
    const imported = await env.DB.prepare("SELECT 1 AS present FROM alfacrm_raw_observations LIMIT 1").first();
    if (imported) return privateJson({ error: "Этот источник уже содержит импорт. Смена аккаунта требует отдельного переноса данных, чтобы не смешать одинаковые ID разных AlfaCRM." }, 409);
  }
  const email = clean(body.email, 240).toLowerCase();
  const apiKey = cleanSecret(body.apiKey, 1024);
  const appKey = cleanSecret(body.appKey, 1024, true);
  if (!email || !/^\S+@\S+\.\S+$/.test(email)) return privateJson({ error: "Укажите e-mail пользователя AlfaCRM" }, 400);
  if (apiKey.length < 8) return privateJson({ error: "Укажите ключ API (v2api) из AlfaCRM" }, 400);
  const credentials: Credentials = { email, apiKey, appKey };
  const token = await authenticate(endpoint, credentials);
  const session: AlfaSession = { endpoint, token, ...credentials };
  const remoteBranches = await loadRemoteBranches(session);
  if (!remoteBranches.length) return privateJson({ error: "AlfaCRM авторизована, но не вернула ни одного филиала" }, 422);

  const remoteIds = new Set(remoteBranches.map((branch) => branch.id));
  // The old form stored preferences only. Restore its one explicit pair only
  // after real authentication of the same tenant and both branch checks.
  const restoringLegacy = Boolean(previous.legacyDraft && !previous.connectedAt);
  const base = restoringLegacy && previous.endpoint !== endpoint ? defaultState() : previous;
  const nextMappings = Object.fromEntries(Object.entries(base.branchMappings).filter(([remoteId]) => remoteIds.has(remoteId)));
  if (restoringLegacy && base.legacyDraft && !Object.keys(nextMappings).length) {
    const { remoteBranchId, localBranchId } = base.legacyDraft;
    const localBranches = await readLocalBranches();
    if (remoteIds.has(remoteBranchId) && localBranches.some((branch) => branch.id === localBranchId)) {
      nextMappings[remoteBranchId] = localBranchId;
    }
  }
  await saveIntegrationCredential(context.actor, CONNECTION_ID, CREDENTIAL_SCOPE, CREDENTIAL_KIND, JSON.stringify(credentials));
  const current = new Date().toISOString();
  const state: AlfaState = {
    ...base,
    connected: true,
    endpoint,
    emailMasked: maskEmail(email),
    hasAppKey: Boolean(appKey),
    connectedAt: base.connectedAt || current,
    lastCheckedAt: current,
    remoteBranches,
    branchMappings: nextMappings,
    modules: invalidatePreviews(base.modules),
  };
  await persistState(state);
  await env.DB.batch([
    env.DB.prepare(`UPDATE integration_connections SET
      status='Подключено',auth_status='AlfaCRM авторизована · режим только чтение',
      verified_transfer=1,is_enabled=1,last_success_at=?,next_sync_at='',error_count=0,updated_at=?
      WHERE id=?`).bind(current, current, CONNECTION_ID),
    auditStatement(context.actor, "integration.alfacrm_connected", {
      branchCount: remoteBranches.length,
      hasAppKey: Boolean(appKey),
      direction: "read_only_inbound",
    }),
  ]);
  return privateJson({
    state: publicState(state),
    message: `AlfaCRM подключена. Найдено филиалов: ${remoteBranches.length}. Теперь сопоставьте нужные филиалы с ArtHello OS.`,
  });
}

async function refreshBranches(context: RequestContext) {
  const state = await requireConnectedState();
  const session = await storedSession(state);
  const remoteBranches = await loadRemoteBranches(session);
  const current = new Date().toISOString();
  const remoteIds = new Set(remoteBranches.map((branch) => branch.id));
  const next: AlfaState = {
    ...state,
    remoteBranches,
    lastCheckedAt: current,
    branchMappings: Object.fromEntries(Object.entries(state.branchMappings).filter(([remoteId]) => remoteIds.has(remoteId))),
  };
  await persistState(next);
  await env.DB.batch([
    env.DB.prepare("UPDATE integration_connections SET last_success_at=?,error_count=0,updated_at=? WHERE id=?")
      .bind(current, current, CONNECTION_ID),
    auditStatement(context.actor, "integration.alfacrm_connection_checked", { branchCount: remoteBranches.length }),
  ]);
  return privateJson({ state: publicState(next), message: `Соединение работает. AlfaCRM вернула филиалов: ${remoteBranches.length}.` });
}

async function saveBranchMappings(context: RequestContext, body: Record<string, unknown>) {
  const state = await requireConnectedState();
  const requested = body.mappings && typeof body.mappings === "object" && !Array.isArray(body.mappings)
    ? body.mappings as Record<string, unknown>
    : {};
  const remoteIds = new Set(state.remoteBranches.map((branch) => branch.id));
  const localBranches = await readLocalBranches();
  const localIds = new Set(localBranches.map((branch) => branch.id));
  const mappings: Record<string, string> = {};
  for (const [remoteId, localIdValue] of Object.entries(requested)) {
    const localId = clean(localIdValue, 80);
    if (!localId) continue;
    if (!remoteIds.has(remoteId)) return privateJson({ error: "В сопоставлении есть неизвестный филиал AlfaCRM" }, 400);
    if (!localIds.has(localId)) return privateJson({ error: "Выберите существующий активный филиал ArtHello OS" }, 400);
    mappings[remoteId] = localId;
  }
  if (!Object.keys(mappings).length) return privateJson({ error: "Сопоставьте хотя бы один филиал" }, 400);
  const unchanged = JSON.stringify(Object.entries(state.branchMappings).sort()) === JSON.stringify(Object.entries(mappings).sort());
  const next = { ...state, branchMappings: mappings, modules: unchanged ? state.modules : defaultState().modules };
  await persistState(next);
  await env.DB.batch([
    auditStatement(context.actor, "integration.alfacrm_branch_mapping_saved", {
      selectedRemoteBranches: Object.keys(mappings),
      mappingCount: Object.keys(mappings).length,
    }),
  ]);
  return privateJson({ state: publicState(next), message: `Сопоставлено филиалов: ${Object.keys(mappings).length}. Данные ещё не загружались.` });
}

async function previewModule(context: ImportContext, body: Record<string, unknown>) {
  const module = normalizeModule(body.module);
  const state = await requireConnectedState();
  const denial = dependencyError(module, state);
  if (denial) return privateJson({ error: denial }, 409);
  const selectedBranches = mappedRemoteBranches(state);
  if (!selectedBranches.length) return privateJson({ error: "Сначала сопоставьте филиалы" }, 409);
  await assertMappedBranchAccess(context, state);
  const params = moduleParams(module, body);
  assertDeferralOwner(context, params.deferMissingStatusBranch, state.modules.families.deferredCustomer);
  const session = await storedSession(state);
  let count = 0;
  let countUnit = "записей";
  let customerSignature = "";
  let previewDeferredCustomer: ModuleState['deferredCustomer'];
  if (module === "subscriptions") {
    const customers = await readImportedCustomers(selectedBranches);
    count = customers.length;
    customerSignature = await hashText(JSON.stringify(customers));
    countUnit = "клиентов к проверке";
  } else {
    const rows = await fetchModuleRecords(session, module, selectedBranches, params);
    previewDeferredCustomer = await missingStatusDeferral(rows, params.deferMissingStatusBranch);
    assertSchedulerDeferral(context, module, state.modules.families.deferredCustomer, previewDeferredCustomer);
    if (module === 'families' && state.modules.families.deferredCustomer &&
      previewDeferredCustomer?.key !== state.modules.families.deferredCustomer.key)
      throw new AlfaApiError('Ранее исключённая запись без статуса изменилась. Новая сверка обязательна; карточки сохранены.', 409);
    count = currentProjectionRows(module, rows, previewDeferredCustomer?.key).length;
  }
  const previewToken = crypto.randomUUID();
  const previewSignature = await previewSignatureFor(module, state, params);
  const moduleState: ModuleState = {
    ...state.modules[module],
    status: "previewed",
    previewCount: count,
    lastPreviewAt: new Date().toISOString(),
    previewToken,
    previewSignature,
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    cursor: 0,
    customerSignature,
    previewDeferredCustomer,
    note: module === "subscriptions"
      ? "Текущие денежные остатки читаются заново из карточек импортированных клиентов. Количество занятий и баланс абонемента не считаются деньгами. Отсутствующий денежный остаток не заменяется нулём."
      : module === "finance"
        ? "Это движения CRM с выбранной даты. После чтения они сохраняются как исходные данные; денежные проводки ожидают подтверждённого сопоставления типов платежей."
        : "Предпросмотр ничего не записал в ArtHello OS.",
  };
  const next = { ...state, modules: { ...state.modules, [module]: moduleState } };
  await persistState(next);
  await env.DB.batch([
    auditStatement(context.actor, "integration.alfacrm_module_previewed", {
      module,
      count,
      selectedRemoteBranches: selectedBranches,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
    }),
  ]);
  return privateJson({
    state: publicState(next),
    module,
    count,
    countUnit,
    deferredCount: previewDeferredCustomer ? 1 : 0,
    previewToken,
    message: `Предпросмотр готов: ${count} ${countUnit}. В ArtHello OS пока ничего не изменено.${module === "subscriptions" ? " Остатки будут проверены при импорте; отсутствующие и нечисловые значения не заменяются нулём." : ""}`,
  });
}

async function importModule(context: ImportContext, body: Record<string, unknown>) {
  const module = normalizeModule(body.module);
  const state = await requireConnectedState();
  const denial = dependencyError(module, state);
  if (denial) return privateJson({ error: denial }, 409);
  const selectedBranches = mappedRemoteBranches(state);
  if (!selectedBranches.length) return privateJson({ error: "Сначала сопоставьте филиалы" }, 409);
  await assertMappedBranchAccess(context, state);
  const storedModule = state.modules[module];
  // Finance preview signs both dates. Import must reuse its server-stored end
  // date even if the UTC day changes; the token, scope and TTL checks still apply.
  const params = moduleParams(module, body, module === "finance" ? storedModule.dateTo || undefined : undefined);
  assertDeferralOwner(context, params.deferMissingStatusBranch, state.modules.families.deferredCustomer);
  if (!(await legacyMigrationEvidence(state)).complete) return privateJson({ error: "Обнаружен прежний формат AlfaCRM без истории наблюдений. Сначала требуется проверенный перенос источников; существующие записи сохранены." }, 409);
  const previewToken = clean(body.previewToken, 80);
  const signature = await previewSignatureFor(module, state, params);
  if (!previewToken || previewToken !== storedModule.previewToken || signature !== storedModule.previewSignature) {
    return privateJson({ error: "Параметры изменились после предпросмотра. Выполните предпросмотр ещё раз." }, 409);
  }
  const previewAt = Date.parse(storedModule.lastPreviewAt);
  const previewAge = Date.now() - previewAt;
  const previewTtl = module === "subscriptions" ? SUBSCRIPTION_PREVIEW_TTL_MS : PREVIEW_TTL_MS;
  if (!Number.isFinite(previewAt) || previewAge < 0 || previewAge >= previewTtl) {
    return privateJson({ error: `Предпросмотр устарел или его время не подтверждено. Выполните предпросмотр ещё раз; он действует ${module === "subscriptions" ? "6 часов" : "30 минут"}.` }, 409);
  }
  const otherAccount = await env.DB.prepare("SELECT 1 AS found FROM alfacrm_import_batches WHERE json_valid(scope) AND json_extract(scope,'$.endpoint') IS NOT NULL AND json_extract(scope,'$.endpoint')<>? LIMIT 1").bind(state.endpoint).first();
  if (otherAccount) return privateJson({ error: "Этот реестр уже связан с другим аккаунтом AlfaCRM. Смена источника требует отдельного переноса идентификаторов." }, 409);
  const session = await storedSession(state);
  const localBranches = await readLocalBranches();
  let rows: FetchedRecord[] = [];
  let complete = true;
  let nextCursor = storedModule.cursor;
  if (module === "subscriptions") {
    const customers = await readImportedCustomers(selectedBranches);
    if (storedModule.customerSignature !== await hashText(JSON.stringify(customers))) {
      return privateJson({ error: "Список клиентов изменился. Повторите предпросмотр абонементов." }, 409);
    }
    const start = Math.min(storedModule.cursor, customers.length);
    const portion = customers.slice(start, start + SUBSCRIPTION_CHUNK_SIZE);
    for (const customer of portion) {
      // Refresh only this already imported customer; never reuse the family import's
      // potentially stale balance or accept an upstream response that ignored its ID.
      const freshCustomers = await fetchPaged(session, `${customer.remoteBranchId}/customer/index`, { id: customer.customerId, is_study: 1, removed: 0 });
      if (freshCustomers.length > 1 || freshCustomers.some((item) => scalar(item.id) !== customer.customerId)) {
        throw new Error("AlfaCRM вернула другой состав клиентов вместо выбранной карточки. Остатки не импортированы.");
      }
      if (freshCustomers.some(item => alfaBranchDisposition('families', { remoteBranchId: customer.remoteBranchId, item }) !== 'accepted')) {
        throw new AlfaApiError('Клиент больше не подтверждён в выбранном филиале. Сначала пересверьте семьи.', 409);
      }
      const tariffs = await fetchPaged(session, `${customer.remoteBranchId}/customer-tariff/index?customer_id=${encodeURIComponent(customer.customerId)}`, { dead: false });
      if (tariffs.some((item) => scalar(item.customer_id) && scalar(item.customer_id) !== customer.customerId)) {
        throw new Error("AlfaCRM вернула абонемент другого клиента. Остатки не импортированы.");
      }
      // Namespace v2 records so old tariff IDs cannot collide with customer IDs.
      // Preserve both original payloads verbatim inside the immutable observation.
      rows.push({ remoteBranchId: customer.remoteBranchId, item: {
        id: `${SUBSCRIPTION_SOURCE_CONTRACT}:${customer.customerId}`,
        customer_id: customer.customerId,
        source_contract: SUBSCRIPTION_SOURCE_CONTRACT,
        customer: freshCustomers[0] ?? null,
        tariffs,
      } });
    }
    nextCursor = start + portion.length;
    complete = nextCursor >= customers.length;
  } else {
    rows = await fetchModuleRecords(session, module, selectedBranches, params);
  }

  const deferredCustomer = await missingStatusDeferral(rows, params.deferMissingStatusBranch);
  assertSchedulerDeferral(context, module, state.modules.families.deferredCustomer, deferredCustomer);
  if (module === 'families' && state.modules.families.deferredCustomer &&
    deferredCustomer?.key !== state.modules.families.deferredCustomer.key)
    throw new AlfaApiError('Ранее исключённая запись без статуса изменилась. Новая сверка обязательна; карточки сохранены.', 409);
  if (JSON.stringify(deferredCustomer) !== JSON.stringify(storedModule.previewDeferredCustomer))
    throw new AlfaApiError('Исключённая запись изменилась после предпросмотра. Повторите проверку.', 409);
  const projectionRows = currentProjectionRows(module, rows, deferredCustomer?.key);
  if (module === 'families') for (const row of projectionRows) familyLocalBranch(state, row.remoteBranchId, row.item);
  // Remember identities already published before this snapshot creates new branch copies.
  const existingIdentityIds = module === "families" || module === "staff"
    ? new Set((await readIdentityIndex(env.DB)).cards.map(card => card.id)) : new Set<string>();
  const batchId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO alfacrm_import_batches (id,module,scope,status,created_at) VALUES (?,?,?,'projecting',?)")
    .bind(batchId, module, JSON.stringify({ endpoint: state.endpoint, selectedBranches, params }), new Date().toISOString()).run();
  const rawCount = await upsertRawRecords(module, rows, batchId, deferredCustomer?.key);
  // Keep every immutable upstream observation, including the evidence that a
  // teacher is inactive or ended. Lifecycle filtering only shapes the current
  // ArtHello projection and the set used to reconcile departed employees.
  let accepted = 0;
  let rejected = 0;
  let invalidBalanceCount = 0;
  let subscriptionRecords = 0;
  let projectionBlocked = false;
  let lessonRejectionReasons: { missingGroup: number; missingDate: number; unknownGroup: number } | undefined;
  let unresolvedLessonGroupLinks = 0;
  if (module === "families") ({ accepted, rejected } = await canonicalizeFamilies(projectionRows, state, localBranches, context.actor));
  if (module === "staff") ({ accepted, rejected } = await canonicalizeStaff(projectionRows, state, localBranches, context.actor));
  if (module === "groups") ({ accepted, rejected } = await canonicalizeGroups(projectionRows, state, localBranches));
  if (module === "lessons") {
    const result = await canonicalizeLessons(projectionRows, state, context.actor);
    ({ accepted, rejected } = result);
    lessonRejectionReasons = result.rejectionReasons;
    unresolvedLessonGroupLinks = result.unresolvedGroupLinks;
  }
  if (module === "subscriptions") ({ accepted, rejected, invalidBalanceCount, subscriptionRecords } = await canonicalizeSubscriptions(projectionRows, state));
  if (module === "finance") {
    ({ accepted, rejected, projectionBlocked } = await canonicalizeFinance(projectionRows, state));
    // Missing is evidence only after every page in every selected branch was
    // fetched and all scoped records passed validation. Raw observations stay.
    if (complete && rejected === 0 && !projectionBlocked) {
      await env.DB.batch(selectedBranches.map(branch => env.DB.prepare(`INSERT INTO alfacrm_payment_missing
        (remote_branch,payment_id,batch_id)
        SELECT p.remote_branch,p.payment_id,? FROM alfacrm_payment_register p
        WHERE p.remote_branch=? AND p.document_date BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM alfacrm_raw_observations o WHERE o.batch_id=?
            AND o.module='finance' AND o.remote_branch_id=p.remote_branch AND o.record_id=p.payment_id)
        ON CONFLICT(remote_branch,payment_id) DO NOTHING`)
        .bind(batchId, branch, params.dateFrom, params.dateTo, batchId)));
    }
  }

  // Only a fully fetched and fully accepted snapshot proves that missing records departed.
  // Raw observations stay immutable; only the selected current projection is reconciled.
  if (complete && rejected === 0 && ["families", "staff", "groups"].includes(module)) {
    await reconcileCurrentSnapshot(module, selectedBranches, projectionRows, state, deferredCustomer?.key);
  }
  if (complete && rejected === 0 && (module === "families" || module === "staff")) await confirmSharedAlfaIdentities(projectionRows, module, state, context.actor, batchId, existingIdentityIds);
  await refreshIdentityProjections(env.DB);
  if ((module === "groups" || module === "families") && rejected === 0) await syncMembershipsFromFamilyRaw(state, context.actor, module === 'families' ? deferredCustomer?.key ?? '' : state.modules.families.deferredCustomer?.key ?? '');
  await refreshIdentityProjections(env.DB);
  await env.DB.prepare("UPDATE alfacrm_import_batches SET status=? WHERE id=?")
    .bind(projectionBlocked ? "blocked" : rejected ? "partial" : "complete", batchId).run();
  const current = new Date().toISOString();
  const importedCount = module === "subscriptions"
    ? (storedModule.status === "importing" ? storedModule.importedCount : 0) + accepted
    : accepted;
  const moduleState: ModuleState = {
    ...storedModule,
    deferredCustomer: module === 'families' ? deferredCustomer : storedModule.deferredCustomer,
    scopeContract: complete && rejected === 0 && !projectionBlocked ? ALFA_SCOPE_CONTRACT : storedModule.scopeContract,
    customerPolicyContract: module === 'families' && complete && rejected === 0 ? CUSTOMER_POLICY_CONTRACT : storedModule.customerPolicyContract,
    status: rejected || projectionBlocked ? "error" : complete ? "imported" : "importing",
    previewToken: complete || rejected > 0 ? "" : storedModule.previewToken,
    previewSignature: complete || rejected > 0 ? "" : storedModule.previewSignature,
    importedCount,
    ...(module === "subscriptions" ? { subscriptionCount: (storedModule.status === "importing" ? storedModule.subscriptionCount ?? 0 : 0) + subscriptionRecords } : {}),
    lastImportAt: current,
    cursor: complete || rejected > 0 ? 0 : nextCursor,
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    note: projectionBlocked ? FINANCE_DIRECTION_UNVERIFIED_MESSAGE : rejected ? `Пропущено записей: ${rejected}.${lessonRejectionReasons ? ` Без группы или ID: ${lessonRejectionReasons.missingGroup}; без даты: ${lessonRejectionReasons.missingDate}; группа отсутствует в текущем справочнике: ${lessonRejectionReasons.unknownGroup}.` : ""}${invalidBalanceCount ? ` Остаток отсутствует или не является корректным числом: ${invalidBalanceCount}; прежние подтверждённые остатки сохранены.` : ""} Выбывшие карточки не архивировались; исправьте данные и повторите предпросмотр.` : complete
      ? moduleCompletionNote(module) + (deferredCustomer ? ' Одна запись без статуса исключена по решению собственника; её карточки и связи сохранены.' : '')
      : `Загружено пакетами: обработано клиентов ${nextCursor}. Следующий пакет запускается автоматически.`,
  };
  const next = { ...state, modules: { ...state.modules, [module]: moduleState } };
  await persistState(next);
  await env.DB.batch([
    env.DB.prepare(`UPDATE integration_connections SET
      last_success_at=CASE WHEN ?=1 THEN ? ELSE last_success_at END,received_count=received_count+?,accepted_count=accepted_count+?,
      rejected_count=rejected_count+?,error_count=0,updated_at=? WHERE id=?`)
      .bind(complete && rejected === 0 && !projectionBlocked ? 1 : 0, current, rows.length, accepted, rejected, current, CONNECTION_ID),
    auditStatement(context.actor, "integration.alfacrm_module_imported", {
      module,
      fetched: rows.length,
      projected: projectionRows.length,
      rawStored: rawCount,
      accepted,
      rejected,
      ...(lessonRejectionReasons ? { lessonRejectionReasons, unresolvedLessonGroupLinks } : {}),
      deferredCustomer,
      invalidBalanceCount,
      projectionBlocked,
      complete: complete && !projectionBlocked && (module !== "finance" || rejected === 0),
      cursor: nextCursor,
      selectedRemoteBranches: selectedBranches,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
    }),
  ]);
  return privateJson({
    state: publicState(next),
    module,
    fetched: rows.length,
    deferredCount: deferredCustomer ? 1 : 0,
    accepted,
    rejected,
    ...(lessonRejectionReasons ? { lessonRejectionReasons, unresolvedLessonGroupLinks } : {}),
    invalidBalanceCount,
    ...(module === "subscriptions" ? { subscriptionRecords } : {}),
    projectionBlocked,
    complete: complete && !projectionBlocked && (module !== "finance" || rejected === 0),
    nextCursor,
    message: rejected || projectionBlocked
      ? moduleState.note
      : complete
      ? `Модуль «${moduleTitle(module)}» загружен. Принято: ${module === "subscriptions" ? importedCount : accepted}, пропущено: ${rejected}.`
      : `Пакет абонементов загружен. Обработано клиентов: ${nextCursor}. Загрузка продолжается автоматически.`,
  });
}

async function disconnect(context: RequestContext) {
  const state = await readState();
  if (state.autosync) state.autosync = { ...state.autosync, enabled: false, outcome: 'paused' };
  const next: AlfaState = { ...state, connected: false, lastCheckedAt: new Date().toISOString() };
  await env.DB.batch([
    env.DB.prepare("DELETE FROM system_runtime_state WHERE state_key=?").bind(CREDENTIAL_STATE_KEY),
    env.DB.prepare("INSERT INTO system_runtime_state (state_key,state_value,updated_at) VALUES (?,?,CURRENT_TIMESTAMP) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP")
      .bind(STATE_KEY, JSON.stringify(next)),
    env.DB.prepare(`UPDATE integration_connections SET
      status='Ожидает доступ',auth_status='Доступ AlfaCRM удалён из ArtHello OS',verified_transfer=0,is_enabled=0,
      next_sync_at='',updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(CONNECTION_ID),
    auditStatement(context.actor, "integration.alfacrm_disconnected", { importedDataPreserved: true }),
  ]);
  return privateJson({ state: publicState(next), message: "Доступ AlfaCRM удалён. Уже импортированные данные ArtHello OS сохранены." });
}

async function storedSession(state: AlfaState): Promise<AlfaSession> {
  const secret = await readIntegrationCredential(CONNECTION_ID, CREDENTIAL_SCOPE, CREDENTIAL_KIND);
  if (!secret) throw new Error("Подключение AlfaCRM не содержит сохранённого ключа. Подключите AlfaCRM заново.");
  let credentials: Credentials;
  try {
    const parsed = JSON.parse(secret) as Partial<Credentials>;
    credentials = {
      email: clean(parsed.email, 240).toLowerCase(),
      apiKey: cleanSecret(parsed.apiKey, 1024),
      appKey: cleanSecret(parsed.appKey, 1024, true),
    };
  } catch {
    throw new Error("Сохранённый доступ AlfaCRM повреждён. Подключите AlfaCRM заново.");
  }
  if (!credentials.email || !credentials.apiKey) throw new Error("Сохранённый доступ AlfaCRM неполный. Подключите AlfaCRM заново.");
  const token = await authenticate(state.endpoint, credentials);
  return { endpoint: state.endpoint, token, ...credentials };
}

async function authenticate(endpoint: string, credentials: Credentials) {
  const response = await alfaFetch(`${endpoint}/v2api/auth/login`, {
    method: "POST",
    headers: alfaHeaders("", credentials.appKey),
    body: JSON.stringify({ email: credentials.email, api_key: credentials.apiKey }),
  });
  const payload = await readJson(response);
  const token = record(payload)?.token;
  if (!response.ok || typeof token !== "string" || token.length < 10) {
    throw new AlfaApiError(response.status === 401 || response.status === 403
      ? "AlfaCRM отклонила e-mail или ключ API. Проверьте доступ v2api в карточке пользователя."
      : `AlfaCRM не подтвердила авторизацию (${response.status}).`);
  }
  return token;
}

async function loadRemoteBranches(session: AlfaSession): Promise<RemoteBranch[]> {
  const items = await fetchPaged(session, "branch/index", { is_active: 1 });
  const result = items.flatMap((item) => {
    if (item.is_active !== undefined && item.is_active !== 1 && item.is_active !== "1" && item.is_active !== true) return [];
    const id = scalar(item.id ?? item.branch_id);
    if (!id) return [];
    const name = scalar(item.name ?? item.title ?? item.branch_name) || `Филиал ${id}`;
    return [{ id, name: name.slice(0, 160) }];
  });
  return [...new Map(result.map((branch) => [branch.id, branch])).values()].sort((a, b) => a.name.localeCompare(b.name, "ru"));
}

async function fetchModuleRecords(session: AlfaSession, module: ModuleKey, branchIds: string[], params: { dateFrom: string; dateTo: string }) {
  const rows: FetchedRecord[] = [];
  for (const remoteBranchId of branchIds) {
    let path = "";
    let filters: JsonRecord = {};
    if (module === "families") {
      path = `${remoteBranchId}/customer/index`;
      filters = { is_study: 1, removed: 0, withGroups: true };
    } else if (module === "staff") {
      path = `${remoteBranchId}/teacher/index`;
      filters = { removed: 0 };
    } else if (module === "groups") {
      path = `${remoteBranchId}/group/index`;
      filters = { removed: 0 };
    } else if (module === "lessons") {
      path = `${remoteBranchId}/lesson/index`;
      filters = { date_from: params.dateFrom, date_to: params.dateTo };
      // The unfiltered endpoint is not a complete snapshot of all states.
      // Keep one source lesson per branch even if it moves between reads.
      const readStatuses = async () => {
        const snapshot: FetchedRecord[] = [];
        const seen = new Set<string>();
        for (const status of [1, 2, 3]) {
          const lessons = await fetchPaged(session, path, { ...filters, status });
          for (const item of lessons) {
            const id = scalar(item.id);
            if (!id || seen.has(id)) throw new AlfaApiError('AlfaCRM повторила ID занятий между статусами. Полнота загрузки не подтверждена; повторите чтение.');
            if (scalar(item.status) !== String(status)) throw new AlfaApiError('AlfaCRM не подтвердила статус занятия. Изменения не применены.');
            const date = isoDate(item.date ?? item.lesson_date);
            if (!date || date < params.dateFrom || date > params.dateTo) throw new AlfaApiError('AlfaCRM не подтвердила период занятия. Изменения не применены.');
            seen.add(id);
            snapshot.push({ remoteBranchId, item });
          }
        }
        return snapshot;
      };
      const first = await readStatuses();
      const second = await readStatuses();
      const signature = (snapshot: FetchedRecord[]) => JSON.stringify(snapshot.map(row => JSON.stringify(row.item)).sort());
      if (signature(first) !== signature(second)) throw new AlfaApiError('Состав занятий AlfaCRM изменился между полными чтениями. Изменения не применены; повторите чтение.');
      rows.push(...second);
      continue;
    } else if (module === "finance") {
      path = `${remoteBranchId}/pay/index`;
      filters = { date_from: params.dateFrom.replace(/-/g, "."), date_to: params.dateTo.replace(/-/g, ".") };
    } else {
      continue;
    }
    const items = await fetchPaged(session, path, filters, module === "finance");
    if (module === 'families') {
      const dictionary = await fetchPaged(session, `${remoteBranchId}/study-status/index`, {});
      rows.push(...resolveCustomerStatuses(items, dictionary).map(({ record, statusName }) => ({ remoteBranchId, item: record, statusName })));
    } else if (module === 'finance') {
      // AlfaCRM can return historical payments even when date_from/date_to are
      // supplied. Never stage a payment outside the requested transition range.
      const scoped = items.filter(item => {
        if (item.branch_id !== undefined && item.branch_id !== null && scalar(item.branch_id) !== remoteBranchId)
          throw new AlfaApiError('AlfaCRM вернула оплату другого филиала. Полнота загрузки не подтверждена.');
        const date = isoDate(item.document_date);
        if (!date) throw new AlfaApiError('AlfaCRM вернула оплату без проверяемой даты документа. Загрузка остановлена.');
        return date >= params.dateFrom && date <= params.dateTo;
      });
      rows.push(...scoped.map(item => ({ remoteBranchId, item })));
    } else rows.push(...items.map((item) => ({ remoteBranchId, item })));
  }
  const schoolOnly = await readAtlasSchoolOnly(env.DB);
  return rows.filter(row => !['families','finance'].includes(module) || sourceCustomerAllowed(schoolOnly, row.remoteBranchId,
    scalar(module === 'families' ? row.item.id : row.item.customer_id ?? record(row.item.customer)?.id)));
}

function assertDeferralOwner(context: ImportContext, branch: string | undefined, approved?: ModuleState['deferredCustomer']) {
  if (branch && ('scheduler' in context ? approved?.key.split(':')[0] !== branch : !canonicalOwner(context)))
    throw new AlfaApiError('Исключение записи подтверждает только собственник', 403);
}

function assertSchedulerDeferral(context: ImportContext, module: ModuleKey,
  approved?: ModuleState['deferredCustomer'], observed?: ModuleState['deferredCustomer']) {
  if ('scheduler' in context && module === 'families' &&
    (approved?.key !== observed?.key || approved?.hash !== observed?.hash))
    throw new AlfaApiError('Исключённая запись AlfaCRM изменилась. Автообновление остановлено до проверки собственником; карточки сохранены.', 409);
}

async function missingStatusDeferral(rows: FetchedRecord[], branch?: string): Promise<ModuleState['deferredCustomer']> {
  if (!branch) return undefined;
  const scoped = scopedAlfaRows('families', rows);
  const unknown = scoped.filter(row => customerPolicy(row.statusName).lifecycle === 'review');
  if (unknown.length !== 1 || unknown[0].remoteBranchId !== branch || scalar(unknown[0].item.study_status_id))
    throw new AlfaApiError('Исключить можно ровно одну запись без статуса в выбранном филиале. Требуется новая сверка.', 409);
  const row = unknown[0];
  return { key: `${row.remoteBranchId}:${scalar(row.item.id)}`, hash: await hashText(JSON.stringify(row)) };
}

function currentProjectionRows(module: ModuleKey, rows: FetchedRecord[], deferredKey?: string) {
  let scoped: FetchedRecord[];
  try { scoped = scopedAlfaRows(module, rows); }
  catch { throw new AlfaApiError("AlfaCRM не подтвердила филиал или состояние записи. Загрузка остановлена; существующие карточки сохранены.", 409); }
  if (module !== 'families') return scoped;
  scoped = scoped.filter(row => `${row.remoteBranchId}:${scalar(row.item.id)}` !== deferredKey);
  if (scoped.some(row => customerPolicy(row.statusName).lifecycle === 'review')) {
    throw new AlfaApiError('Есть клиенты с неподтверждённым статусом AlfaCRM. Выполните проверку клиентов и исправьте статус в источнике; существующие карточки сохранены.', 409);
  }
  return scoped.filter(row => customerPolicy(row.statusName).include);
}

async function fetchPaged(session: AlfaSession, path: string, filters: JsonRecord, requireTotal = false) {
  const items: JsonRecord[] = [];
  const seenPages = new Set<string>();
  const seenIds = new Set<string>();
  let expectedTotal: number | null = null;
  for (let page = 0; page < 120; page += 1) {
    const response = await alfaFetch(`${session.endpoint}/v2api/${path}`, {
      method: "POST", headers: alfaHeaders(session.token, session.appKey),
      body: JSON.stringify({ ...filters, page, pageSize: PAGE_SIZE }),
    });
    if (response.status === 401) throw new AlfaApiError("Сессия AlfaCRM истекла во время чтения. Повторите действие — ключ в ArtHello OS сохранён.");
    if (!response.ok) throw new AlfaApiError(`AlfaCRM не выполнила чтение данных (${response.status}).`);
    const payload = await readJson(response);
    const pageItems = listItems(payload);
    const total = totalItems(payload);
    if (requireTotal && total === null && expectedTotal === null) throw new AlfaApiError("AlfaCRM не подтвердила общее количество оплат. Загрузка остановлена; прежние сверки сохранены.");
    if (total !== null) {
      if (expectedTotal !== null && total !== expectedTotal) throw new AlfaApiError("Список AlfaCRM изменился во время чтения. Повторите предпросмотр.");
      expectedTotal = total;
    }
    const fingerprint = await hashText(JSON.stringify(pageItems));
    if (pageItems.length && seenPages.has(fingerprint)) throw new AlfaApiError("AlfaCRM повторила страницу. Полнота загрузки не подтверждена; изменения не применены.");
    seenPages.add(fingerprint);
    for (const item of pageItems) {
      const id = scalar(item.id ?? item.customer_id ?? item.student_id);
      if (id && seenIds.has(id)) throw new AlfaApiError("AlfaCRM повторила ID на страницах. Полнота загрузки не подтверждена; повторите чтение.");
      if (id) seenIds.add(id);
    }
    items.push(...pageItems);
    if (expectedTotal !== null) {
      if (items.length > expectedTotal) throw new AlfaApiError("Количество записей AlfaCRM не совпало с итогом. Повторите чтение.");
      if (items.length === expectedTotal) return items;
      if (!pageItems.length) throw new AlfaApiError("AlfaCRM вернула неполный список. Изменения не применены.");
      // The service may enforce its own page size smaller than our requested size.
    } else if (!pageItems.length) {
      return items;
    }
  }
  throw new AlfaApiError("Достигнут предел страниц AlfaCRM. Полнота загрузки не подтверждена; сузьте выборку.");
}

async function alfaFetch(input: string, init: RequestInit) {
  let release: (() => void) | undefined;
  const previous = requestTail;
  requestTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    const wait = Math.max(0, MIN_REQUEST_INTERVAL_MS - (Date.now() - lastRequestStartedAt));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastRequestStartedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const transport = (env as unknown as { ALFACRM_TRANSPORT?: RuntimeFetcher }).ALFACRM_TRANSPORT;
      if (!transport) {
        throw new AlfaApiError("Серверный канал AlfaCRM не настроен. Подключение не изменено.", 503);
      }
      let response: Response;
      try {
        // The internal hop uses workerd's supported manual mode. The Node
        // transport independently validates the tenant, path, method and
        // headers, then also refuses to follow an upstream redirect.
        response = await transport.fetch(new Request(input, {
          ...init,
          signal: controller.signal,
          cache: "no-store",
          redirect: "manual",
        }));
      } catch {
        if (controller.signal.aborted) {
          throw new AlfaApiError("Сервер ArtHello не дождался ответа AlfaCRM. Подключение не изменено; повторите после восстановления связи.", 504);
        }
        throw new AlfaApiError("Сервер ArtHello не смог установить защищённое соединение с AlfaCRM. Подключение не изменено; требуется восстановить связь на сервере.", 502);
      }
      const transportFailure = response.headers.get("x-arthello-upstream-error");
      if (transportFailure === "timeout") {
        await response.body?.cancel();
        throw new AlfaApiError("Сервер ArtHello не дождался ответа AlfaCRM. Подключение не изменено; повторите после восстановления связи.", 504);
      }
      if (transportFailure === "unavailable") {
        await response.body?.cancel();
        throw new AlfaApiError("Сервер ArtHello не смог установить защищённое соединение с AlfaCRM. Подключение не изменено; требуется восстановить связь на сервере.", 502);
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new AlfaApiError("AlfaCRM перенаправила запрос. Проверьте адрес аккаунта; данные доступа на другой адрес не отправлялись.");
      }
      return response;
    } finally {
      clearTimeout(timeout);
    }
  } finally {
    release?.();
  }
}

function alfaHeaders(token: string, appKey: string) {
  return {
    accept: "application/json",
    "content-type": "application/json",
    ...(token ? { "X-ALFACRM-TOKEN": token } : {}),
    ...(appKey ? { "X-APP-KEY": appKey } : {}),
  };
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > 6_000_000) throw new AlfaApiError("AlfaCRM вернула слишком большой ответ. Сузьте период или набор данных.");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AlfaApiError("AlfaCRM вернула некорректный ответ.");
  }
}

type DiarySnapshot = ReturnType<typeof buildDiaryDirectory> & {schedule?:typeof schoolSchedule};
async function directorySnapshot(branchId: string, sequence: number, classes: DirectoryClass[], includeSchedule=false): Promise<DiarySnapshot> {
  const groups = (await env.DB.prepare('SELECT id,unit_entity_id AS branchId,status,teacher_entity_id AS teacherId FROM education_groups WHERE unit_entity_id=? ORDER BY id').bind(branchId).all<{id:string;branchId:string;status:string;teacherId:string}>()).results ?? [];
  const memberships = (await env.DB.prepare(`SELECT s.child_entity_id AS childId,s.family_entity_id AS familyId,s.group_id AS groupId,c.display_name AS displayName
    FROM education_students s JOIN education_groups g ON g.id=s.group_id JOIN entities c ON c.id=s.child_entity_id JOIN entities f ON f.id=s.family_entity_id
    WHERE g.unit_entity_id=? AND g.status='Активна' AND s.status='Активен' AND c.status='Активна' AND f.status='Активна' ORDER BY s.id`).bind(branchId).all<{childId:string;familyId:string;groupId:string;displayName:string}>()).results ?? [];
  const teachers = (await env.DB.prepare("SELECT e.id,e.display_name AS displayName,e.metadata,h.position_id AS positionId FROM entities e LEFT JOIN hr_employees h ON h.id=e.id WHERE e.entity_type='Сотрудник' AND e.status='Активна' ORDER BY e.id").all<{id:string;displayName:string;metadata:string;positionId:string}>()).results ?? [];
  const snapshot:DiarySnapshot=buildDiaryDirectory(branchId, sequence, classes, groups, memberships, teachers);
  if(includeSchedule) {
    if(branchId!=='BR-SCHOOL' || classes.length!==6 || new Set(classes.map(row=>row.grade)).size!==6 || !classes.every(row=>row.grade>=1 && row.grade<=6)) throw new AlfaApiError('Для Лист2 нужны подтверждённые классы 1–6 школы 1–11',409);
    snapshot.schedule=schoolSchedule;
  }
  return snapshot;
}

async function sendDirectory(branchId: string, snapshot: DiarySnapshot | null, apply: boolean) {
  const runtime = env as unknown as Record<string, string>;
  const atlas = branchId === 'BR-ATLAS-SCHOOL';
  const origin = runtime[atlas ? 'ATLAS_PUBLIC_ORIGIN' : 'SCHOOL_PUBLIC_ORIGIN'] ?? '';
  const secret = runtime[atlas ? 'ATLAS_CENTRAL_ACCESS_SECRET' : 'CENTRAL_ACCESS_SECRET'] ?? '';
  let url: URL;
  try { url = new URL(origin); } catch { throw new AlfaApiError('Адрес дневника не настроен',409); }
  if(url.protocol!=='https:' || url.origin!==origin || url.username || url.password || secret.length<32) throw new AlfaApiError('Не подтверждены адрес или ключ дневника',409);
  const body=JSON.stringify({systemId:atlas?'SYS-SCHOOL-ATLAS':'SYS-SCHOOL-1-11',branchId,action:snapshot===null?'inspect':apply?'apply':'preview',snapshot});
  const timestamp=String(Math.floor(Date.now()/1000));
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=[...new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(`${timestamp}.${body}`)))].map(b=>b.toString(16).padStart(2,'0')).join('');
  const transport=(env as unknown as {DIARY_DIRECTORY_TRANSPORT?:RuntimeFetcher}).DIARY_DIRECTORY_TRANSPORT;
  if(!transport) throw new AlfaApiError('Серверный канал дневника не настроен',503);
  const response=await transport.fetch(new Request(`${origin}/api/internal/directory-sync`,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(30_000),headers:{'content-type':'application/json','x-arthello-timestamp':timestamp,'x-arthello-signature':signature},body}));
  if(!response.ok) throw new AlfaApiError(`Дневник не подтвердил справочник (HTTP ${response.status}). Доступы не изменялись.`,409);
  const result=await response.json() as {digest?:string;sequence?:number;applied?:boolean;archived?:number;scheduleLessons?:number;unassignedLessons?:number;classes?:Array<{id:string;name:string;grade:number}>};
  if(snapshot===null) {
    if(!Array.isArray(result.classes) || result.classes.some(row=>!row || typeof row.id!=='string' || typeof row.name!=='string' || !Number.isInteger(row.grade))) throw new AlfaApiError('Дневник не подтвердил список классов',409);
    return result;
  }
  if(result.digest!==await hashText(JSON.stringify(snapshot)) || result.sequence!==snapshot.sequence || result.applied!==apply || !Number.isSafeInteger(result.archived) || (result.archived??-1)<0) throw new AlfaApiError('Ответ дневника не совпадает с отправленным справочником',409);
  if(snapshot.schedule && (result.scheduleLessons!==schoolSchedule.lessons.length || !Number.isSafeInteger(result.unassignedLessons) || (result.unassignedLessons??-1)<0 || (result.unassignedLessons??0)>result.scheduleLessons)) throw new AlfaApiError('Дневник не подтвердил уроки утверждённого расписания',409);
  return result;
}

async function readDiaryDirectoryOptions(context: RequestContext, body: Record<string,unknown>) {
  if(!canonicalOwner(context)) return privateJson({error:'Передача справочника доступна только собственнику'},403);
  const state=await requireConnectedState(); await assertMappedBranchAccess(context,state);
  const branchId=clean(body.branchId,60);
  if(!['BR-SCHOOL','BR-ATLAS-SCHOOL'].includes(branchId) || !Object.values(state.branchMappings).includes(branchId)) throw new AlfaApiError('Школа не сопоставлена',409);
  const remote=await sendDirectory(branchId,null,false);
  const groups=(await env.DB.prepare("SELECT id,name FROM education_groups WHERE unit_entity_id=? AND status='Активна' ORDER BY name,id").bind(branchId).all<{id:string;name:string}>()).results??[];
  return privateJson({diaryOptions:{branchId,groups,classes:remote.classes}});
}

async function syncDiaryDirectory(context: RequestContext, body: Record<string,unknown>, apply: boolean) {
  if(!canonicalOwner(context)) return privateJson({error:'Передача справочника доступна только собственнику'},403);
  const state=await requireConnectedState(); await assertMappedBranchAccess(context,state);
  if(state.autosync?.enabled || state.modules.families.status!=='imported' || state.modules.groups.status!=='imported' || state.modules.families.customerPolicyContract!==CUSTOMER_POLICY_CONTRACT || state.modules.families.scopeContract!==ALFA_SCOPE_CONTRACT || state.modules.groups.scopeContract!==ALFA_SCOPE_CONTRACT) throw new AlfaApiError('Сначала завершите сверку семей и групп; перед передачей остановите автообновление',409);
  const branchId=clean(body.branchId,60);
  if(!['BR-SCHOOL','BR-ATLAS-SCHOOL'].includes(branchId) || !Object.values(state.branchMappings).includes(branchId)) throw new AlfaApiError('Школа не сопоставлена',409);
  const key=`diary_directory_preview:${branchId}`;
  const scope=await alfaAutosyncScope(state);
  if(!apply) {
    const snapshot=await directorySnapshot(branchId,Date.now(),body.classes as DirectoryClass[],body.includeSchoolSchedule===true);
    const remote=await sendDirectory(branchId,snapshot,false);
    const token=await hashText(JSON.stringify([scope,snapshot]));
    const plan={token,scope,snapshot,archived:remote.archived,scheduleLessons:remote.scheduleLessons??0,unassignedLessons:remote.unassignedLessons??0,createdAt:Date.now(),applied:false};
    await env.DB.prepare('INSERT INTO system_runtime_state(state_key,state_value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP').bind(key,JSON.stringify(plan)).run();
    return privateJson({diaryDirectory:{branchId,token,students:snapshot.students.length,families:snapshot.families.length,classes:snapshot.classes.length,teachers:snapshot.teachers.length,scheduleLessons:plan.scheduleLessons,unassignedLessons:plan.unassignedLessons,archived:plan.archived,applied:false},message:'Дневник проверил справочник. Передача ещё не применена.'});
  }
  if(!alfaCrmImportEnabled()) return privateJson({error:IMPORT_BLOCKED_MESSAGE},409);
  const row=await env.DB.prepare('SELECT state_value FROM system_runtime_state WHERE state_key=?').bind(key).first<{state_value:string}>();
  if(!row) throw new AlfaApiError('Сначала выполните предпросмотр передачи',409);
  const plan=JSON.parse(row.state_value) as {token:string;scope:string;snapshot:DiarySnapshot;archived:number;scheduleLessons:number;unassignedLessons:number;createdAt:number;applied:boolean};
  if(plan.token!==body.token || plan.scope!==scope || Date.now()-plan.createdAt<0 || Date.now()-plan.createdAt>PREVIEW_TTL_MS) throw new AlfaApiError('Предпросмотр передачи устарел',409);
  const current=await directorySnapshot(branchId,plan.snapshot.sequence,plan.snapshot.classes,!!plan.snapshot.schedule);
  if(await hashText(JSON.stringify([scope,current]))!==plan.token) throw new AlfaApiError('Учебные назначения изменились. Повторите предпросмотр передачи.',409);
  if(!plan.applied) {
    const remote=await sendDirectory(branchId,current,true); plan.applied=true;
    plan.scheduleLessons=remote.scheduleLessons??0;plan.unassignedLessons=remote.unassignedLessons??0;
    await env.DB.batch([env.DB.prepare('UPDATE system_runtime_state SET state_value=?,updated_at=CURRENT_TIMESTAMP WHERE state_key=?').bind(JSON.stringify(plan),key),auditStatement(context.actor,'integration.diary_directory_applied',{branchId,token:plan.token,students:current.students.length})]);
  }
  return privateJson({diaryDirectory:{branchId,token:plan.token,students:current.students.length,families:current.families.length,classes:current.classes.length,teachers:current.teachers.length,scheduleLessons:plan.scheduleLessons,unassignedLessons:plan.unassignedLessons,archived:plan.archived,applied:true},message:'Дневник подтвердил приём справочника. Доступы и пароли не изменялись.'});
}

async function legacyMigrationEvidence(state: AlfaState) {
  const rows = (await env.DB.prepare('SELECT * FROM alfacrm_import_records ORDER BY remote_branch_id,module,record_id').all<JsonRecord>()).results ?? [];
  const token = await hashText(JSON.stringify(['legacy-evidence-v1', state.endpoint, Object.entries(state.branchMappings).sort(), rows]));
  const batchId = `legacy-evidence-${token}`;
  const copies = (await env.DB.prepare('SELECT record_id,payload,payload_hash FROM alfacrm_raw_observations WHERE batch_id=? ORDER BY record_id').bind(batchId).all<{ record_id: string; payload: string; payload_hash: string }>()).results ?? [];
  const expected = await Promise.all(rows.map(async (row, i) => {
    // Preserve the complete legacy row, including its original timestamp/hash.
    // This is historical evidence, never a fresh upstream observation.
    const payload = JSON.stringify(row);
    return { row, recordId: String(i), payload, hash: await hashText(payload) };
  }));
  const byId = new Map(copies.map(row => [row.record_id, row]));
  const complete = copies.length === expected.length && expected.every(row => {
    const copy = byId.get(row.recordId);
    return copy?.payload === row.payload && copy.payload_hash === row.hash;
  });
  return { token, batchId, expected, complete };
}

async function legacyMigration(context: RequestContext, body: Record<string, unknown>, apply: boolean) {
  if (!canonicalOwner(context)) return privateJson({ error: 'Перенос старого источника доступен только собственнику' }, 403);
  const state = await requireConnectedState();
  await assertMappedBranchAccess(context, state);
  const evidence = await legacyMigrationEvidence(state);
  if (!apply) return privateJson({ legacyMigration: { token: evidence.token, count: evidence.expected.length, complete: evidence.complete } });
  if (!alfaCrmImportEnabled()) return privateJson({ error: IMPORT_BLOCKED_MESSAGE }, 409);
  if (state.autosync?.enabled) return privateJson({ error: 'Перед переносом остановите автоматическое обновление' }, 409);
  if (body.token !== evidence.token) return privateJson({ error: 'Состав старых записей или настройки изменились. Повторите предпросмотр переноса.' }, 409);
  if (!evidence.complete) {
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT OR IGNORE INTO alfacrm_import_batches(id,module,scope,status,created_at) VALUES (?,?,?,'legacy_evidence',?)")
      .bind(evidence.batchId, 'legacy_evidence', JSON.stringify({ migration: 'legacy-evidence-v1', targetEndpoint: state.endpoint, originalEndpoint: 'unverified', token: evidence.token }), now).run();
    await runBatches(evidence.expected.map(row => env.DB.prepare(`INSERT OR IGNORE INTO alfacrm_raw_observations
      (id,batch_id,remote_branch_id,module,record_id,payload,payload_hash,observed_at) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(`${evidence.batchId}:${row.recordId}`, evidence.batchId, scalar(row.row.remote_branch_id), 'legacy_evidence', row.recordId, row.payload, row.hash, now)));
    const verified = await legacyMigrationEvidence(state);
    if (verified.token !== evidence.token || !verified.complete) throw new AlfaApiError('Проверка переноса не завершена. Исходные записи сохранены; повторите перенос.', 409);
    await auditStatement(context.actor, 'integration.alfacrm_legacy_evidence_preserved', { count: evidence.expected.length, token: evidence.token }).run();
  }
  return privateJson({ legacyMigration: { token: evidence.token, count: evidence.expected.length, complete: true }, message: 'История старого импорта сохранена и проверена. Карточки и доступы не изменены.' });
}

async function ensureAlfaTables() {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_lesson_facts (
      id TEXT PRIMARY KEY, remote_branch_id TEXT NOT NULL, local_branch_id TEXT NOT NULL,
      source_lesson_id TEXT NOT NULL, lesson_date TEXT NOT NULL,
      group_ids TEXT NOT NULL, unresolved_group_ids TEXT NOT NULL, customer_ids TEXT, teacher_ids TEXT,
      subject_id TEXT, room_id TEXT, source_status TEXT,
      scheduled_at TEXT, ends_at TEXT, payload_hash TEXT NOT NULL, observed_at TEXT NOT NULL,
      UNIQUE(remote_branch_id,source_lesson_id)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_import_batches (
      id TEXT PRIMARY KEY,module TEXT NOT NULL,scope TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_raw_observations (
      id TEXT PRIMARY KEY,batch_id TEXT NOT NULL REFERENCES alfacrm_import_batches(id),
      remote_branch_id TEXT NOT NULL,module TEXT NOT NULL,record_id TEXT NOT NULL,
      payload TEXT NOT NULL,payload_hash TEXT NOT NULL,observed_at TEXT NOT NULL
    )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS alfacrm_raw_observations_batch_record ON alfacrm_raw_observations(batch_id,module,remote_branch_id,record_id)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_current_records (
      remote_branch_id TEXT NOT NULL,module TEXT NOT NULL,record_id TEXT NOT NULL,
      observation_id TEXT NOT NULL REFERENCES alfacrm_raw_observations(id),active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(remote_branch_id,module,record_id)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_projection_lineage (
      projection_table TEXT NOT NULL,projection_id TEXT NOT NULL,
      observation_id TEXT NOT NULL REFERENCES alfacrm_raw_observations(id),
      batch_id TEXT NOT NULL REFERENCES alfacrm_import_batches(id),
      PRIMARY KEY(projection_table,projection_id)
    )`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_raw_observations_no_update BEFORE UPDATE ON alfacrm_raw_observations
      BEGIN SELECT RAISE(ABORT,'AlfaCRM observations are append-only'); END`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_raw_observations_no_delete BEFORE DELETE ON alfacrm_raw_observations
      BEGIN SELECT RAISE(ABORT,'AlfaCRM observations are append-only'); END`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_import_records (
      remote_branch_id TEXT NOT NULL,
      module TEXT NOT NULL,
      record_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(remote_branch_id,module,record_id)
    )`),
    // Additive v2 projection. The legacy tariff table is retained for evidence,
    // but no longer written or used as a monetary source.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_subscription_facts (
      id TEXT PRIMARY KEY,
      remote_branch_id TEXT NOT NULL,
      local_branch_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      source_tariff_id TEXT NOT NULL,
      family_entity_id TEXT NOT NULL,
      tariff_id TEXT,
      valid_from TEXT,
      valid_to TEXT,
      source_balance TEXT,
      source_payload TEXT NOT NULL,
      source_present INTEGER NOT NULL CHECK(source_present IN (0,1)),
      observed_at TEXT NOT NULL,
      UNIQUE(remote_branch_id,customer_id,source_tariff_id)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_customer_balances (
      remote_branch_id TEXT NOT NULL,
      local_branch_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      family_entity_id TEXT NOT NULL,
      balance_minor INTEGER NOT NULL,
      paid_lesson_count INTEGER,
      source_field TEXT NOT NULL CHECK(source_field='Customer.balance'),
      payload_hash TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY(remote_branch_id,customer_id)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_customer_tariffs (
      remote_branch_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      tariff_record_id TEXT NOT NULL,
      tariff_id TEXT NOT NULL DEFAULT '',
      balance_minor INTEGER NOT NULL DEFAULT 0,
      valid_from TEXT NOT NULL DEFAULT '',
      valid_to TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Текущий снимок',
      family_entity_id TEXT NOT NULL DEFAULT '',
      payload_hash TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY(remote_branch_id,customer_id,tariff_record_id)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_payment_register (
      remote_branch TEXT NOT NULL, payment_id TEXT NOT NULL, local_branch TEXT NOT NULL,
      document_date TEXT NOT NULL, amount_minor INTEGER NOT NULL, customer_id TEXT NOT NULL,
      article TEXT NOT NULL, purpose TEXT NOT NULL, PRIMARY KEY(remote_branch,payment_id))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_receipt_links (
      remote_branch TEXT NOT NULL, payment_id TEXT NOT NULL, target_type TEXT NOT NULL,
      target_id TEXT NOT NULL, amount_minor INTEGER NOT NULL, linked_by TEXT NOT NULL,
      linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(remote_branch,payment_id,target_type))`),
    // The existing link table is the active projection. Invalidations retain the
    // exact original link (including actor and timestamp) in append-only history.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_receipt_link_history (
      id INTEGER PRIMARY KEY, remote_branch TEXT NOT NULL, payment_id TEXT NOT NULL,
      target_type TEXT NOT NULL, target_id TEXT NOT NULL, amount_minor INTEGER NOT NULL,
      linked_by TEXT NOT NULL, linked_at TEXT NOT NULL, reason TEXT NOT NULL,
      source_batch_id TEXT NOT NULL DEFAULT '', invalidated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_payment_missing (
      remote_branch TEXT NOT NULL,payment_id TEXT NOT NULL,batch_id TEXT NOT NULL,
      missing_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(remote_branch,payment_id))`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_receipt_history_no_update
      BEFORE UPDATE ON alfacrm_receipt_link_history BEGIN SELECT RAISE(ABORT,'AlfaCRM receipt history is append-only'); END`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_receipt_history_no_delete
      BEFORE DELETE ON alfacrm_receipt_link_history BEGIN SELECT RAISE(ABORT,'AlfaCRM receipt history is append-only'); END`),
    // Upgrade already stored links conservatively: no automatic choice between
    // two conflicting receipts, and no continued counting of a stale amount.
    env.DB.prepare(`INSERT INTO alfacrm_receipt_link_history
      (remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,reason)
      SELECT l.remote_branch,l.payment_id,l.target_type,l.target_id,l.amount_minor,l.linked_by,l.linked_at,'legacy_conflict'
      FROM alfacrm_receipt_links l
      WHERE (l.remote_branch,l.payment_id) IN (SELECT remote_branch,payment_id FROM alfacrm_receipt_links
        GROUP BY remote_branch,payment_id HAVING COUNT(*)>1)
        OR NOT EXISTS (SELECT 1 FROM alfacrm_payment_register p WHERE p.remote_branch=l.remote_branch
          AND p.payment_id=l.payment_id AND p.amount_minor=l.amount_minor AND p.amount_minor>0)`),
    env.DB.prepare(`DELETE FROM alfacrm_receipt_links AS l
      WHERE (l.remote_branch,l.payment_id) IN (SELECT remote_branch,payment_id FROM alfacrm_receipt_links
        GROUP BY remote_branch,payment_id HAVING COUNT(*)>1)
        OR NOT EXISTS (SELECT 1 FROM alfacrm_payment_register p WHERE p.remote_branch=l.remote_branch
          AND p.payment_id=l.payment_id AND p.amount_minor=l.amount_minor AND p.amount_minor>0)`),
    env.DB.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS alfacrm_receipt_links_payment
      ON alfacrm_receipt_links(remote_branch,payment_id)`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_receipt_link_current
      BEFORE INSERT ON alfacrm_receipt_links WHEN NOT EXISTS (
        SELECT 1 FROM alfacrm_payment_register p WHERE p.remote_branch=NEW.remote_branch
          AND p.payment_id=NEW.payment_id AND p.amount_minor=NEW.amount_minor AND p.amount_minor>0
          AND NOT EXISTS (SELECT 1 FROM alfacrm_payment_missing m WHERE m.remote_branch=p.remote_branch AND m.payment_id=p.payment_id))
      BEGIN SELECT RAISE(ABORT,'AlfaCRM payment is not current'); END`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_payment_changed
      AFTER UPDATE ON alfacrm_payment_register
      WHEN OLD.amount_minor<>NEW.amount_minor OR OLD.local_branch<>NEW.local_branch
        OR OLD.document_date<>NEW.document_date OR OLD.customer_id<>NEW.customer_id
      BEGIN
        INSERT INTO alfacrm_receipt_link_history
          (remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,reason,source_batch_id)
          SELECT remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,'payment_changed',
            COALESCE((SELECT o.batch_id FROM alfacrm_current_records c JOIN alfacrm_raw_observations o ON o.id=c.observation_id
              WHERE c.module='finance' AND c.remote_branch_id=NEW.remote_branch AND c.record_id=NEW.payment_id),'')
          FROM alfacrm_receipt_links WHERE remote_branch=NEW.remote_branch AND payment_id=NEW.payment_id;
        DELETE FROM alfacrm_receipt_links WHERE remote_branch=NEW.remote_branch AND payment_id=NEW.payment_id;
      END`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_payment_disappeared
      AFTER INSERT ON alfacrm_payment_missing BEGIN
        INSERT INTO alfacrm_receipt_link_history
          (remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,reason,source_batch_id)
          SELECT remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,'payment_missing',NEW.batch_id
          FROM alfacrm_receipt_links WHERE remote_branch=NEW.remote_branch AND payment_id=NEW.payment_id;
        DELETE FROM alfacrm_receipt_links WHERE remote_branch=NEW.remote_branch AND payment_id=NEW.payment_id;
      END`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_payment_seen_again
      AFTER UPDATE ON alfacrm_payment_register BEGIN
        DELETE FROM alfacrm_payment_missing WHERE remote_branch=NEW.remote_branch AND payment_id=NEW.payment_id;
      END`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS alfacrm_receipt_links_target
      ON alfacrm_receipt_links(target_type,target_id)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS alfacrm_payment_register_period
      ON alfacrm_payment_register(local_branch,document_date)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_finance_snapshots (
      remote_branch_id TEXT NOT NULL,
      payment_id TEXT NOT NULL,
      customer_id TEXT NOT NULL DEFAULT '',
      family_entity_id TEXT NOT NULL DEFAULT '',
      operation_date TEXT NOT NULL,
      direction TEXT NOT NULL,
      amount_minor INTEGER NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      payload_hash TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY(remote_branch_id,payment_id)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS alfacrm_family_merge_candidates (
      remote_branch_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      family_entity_id TEXT NOT NULL,
      match_key TEXT NOT NULL,
      guardian_name TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Ожидает сверки',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(remote_branch_id,customer_id)
    )`),
  ]);
  // Production initializes core finance tables first. Import-only fixtures may
  // intentionally omit them; no receipt can be saved before these guards exist.
  if (await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='financial_operations'").first()) {
    const invalidLink = `l.target_type='management' AND NOT EXISTS (
      SELECT 1 FROM financial_operations f JOIN alfacrm_payment_register p
        ON p.remote_branch=l.remote_branch AND p.payment_id=l.payment_id
      WHERE f.id=l.target_id AND f.object_entity_id=p.local_branch AND f.direction='Поступление'
        AND f.bank_operation_ref='' AND f.amount_minor>=l.amount_minor)`;
    await env.DB.batch([
      // A stale link from an older release is archived, never reassigned.
      env.DB.prepare(`INSERT INTO alfacrm_receipt_link_history
        (remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,reason)
        SELECT l.remote_branch,l.payment_id,l.target_type,l.target_id,l.amount_minor,l.linked_by,l.linked_at,'management_receipt_invalid'
        FROM alfacrm_receipt_links l WHERE ${invalidLink}`),
      env.DB.prepare(`DELETE FROM alfacrm_receipt_links AS l WHERE ${invalidLink}`),
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_management_receipt_link_valid
        BEFORE INSERT ON alfacrm_receipt_links WHEN NEW.target_type='management' AND NOT EXISTS (
          SELECT 1 FROM financial_operations f JOIN alfacrm_payment_register p
            ON p.remote_branch=NEW.remote_branch AND p.payment_id=NEW.payment_id
          WHERE f.id=NEW.target_id AND f.object_entity_id=p.local_branch AND f.direction='Поступление'
            AND f.bank_operation_ref='' AND f.amount_minor>=NEW.amount_minor
              +(SELECT COALESCE(SUM(amount_minor),0) FROM alfacrm_receipt_links
                WHERE target_type='management' AND target_id=NEW.target_id))
        BEGIN SELECT RAISE(ABORT,'Management receipt is not eligible for reconciliation'); END`),
      // All mutation paths, including classification, share the same atomic
      // invalidation. An unchanged branch/classification retains its link.
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_management_receipt_changed
        AFTER UPDATE OF id,object_entity_id,amount_minor,direction,bank_operation_ref ON financial_operations
        WHEN OLD.id IS NOT NEW.id OR OLD.object_entity_id IS NOT NEW.object_entity_id
          OR OLD.amount_minor IS NOT NEW.amount_minor OR OLD.direction IS NOT NEW.direction
          OR OLD.bank_operation_ref IS NOT NEW.bank_operation_ref
        BEGIN
          INSERT INTO alfacrm_receipt_link_history
            (remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,reason)
            SELECT remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,'management_receipt_changed'
            FROM alfacrm_receipt_links WHERE target_type='management' AND target_id=OLD.id;
          DELETE FROM alfacrm_receipt_links WHERE target_type='management' AND target_id=OLD.id;
        END`),
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS alfacrm_management_receipt_deleted
        AFTER DELETE ON financial_operations BEGIN
          INSERT INTO alfacrm_receipt_link_history
            (remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,reason)
            SELECT remote_branch,payment_id,target_type,target_id,amount_minor,linked_by,linked_at,'management_receipt_deleted'
            FROM alfacrm_receipt_links WHERE target_type='management' AND target_id=OLD.id;
          DELETE FROM alfacrm_receipt_links WHERE target_type='management' AND target_id=OLD.id;
        END`),
    ]);
  }
}

async function upsertRawRecords(module: ModuleKey, rows: FetchedRecord[], batchId = crypto.randomUUID(), deferredKey?: string) {
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT OR IGNORE INTO alfacrm_import_batches (id,module,scope,status,created_at) VALUES (?,?,?,'projecting',?)")
    .bind(batchId, module, JSON.stringify({ branches: [...new Set(rows.map((row) => row.remoteBranchId))] }), now).run();
  const statements = [];
  for (const row of rows) {
    const payload = JSON.stringify(row.item);
    const payloadHash = await hashText(payload);
    const id = scalar(row.item.id ?? row.item.customer_id ?? row.item.student_id) || payloadHash;
    const observationId = crypto.randomUUID();
    statements.push(env.DB.prepare(`INSERT INTO alfacrm_raw_observations
      (id,batch_id,remote_branch_id,module,record_id,payload,payload_hash,observed_at) VALUES (?,?,?,?,?,?,?,?)`)
      .bind(observationId, batchId, row.remoteBranchId, module, id, payload, payloadHash, now));
    if (`${row.remoteBranchId}:${id}` !== deferredKey) statements.push(env.DB.prepare(`INSERT INTO alfacrm_current_records (remote_branch_id,module,record_id,observation_id,active)
      VALUES (?,?,?,?,1) ON CONFLICT(remote_branch_id,module,record_id) DO UPDATE SET observation_id=excluded.observation_id,active=1`)
      .bind(row.remoteBranchId, module, id, observationId));
  }
  await runBatches(statements);
  return rows.length;
}

async function reconcileCurrentSnapshot(module: ModuleKey, branchIds: string[], rows: FetchedRecord[], state: AlfaState, deferredKey?: string) {
  const seen = new Set(rows.map(({ remoteBranchId, item }) => `${remoteBranchId}:${scalar(item.id)}`));
  if (deferredKey) seen.add(deferredKey);
  const current = await env.DB.prepare("SELECT remote_branch_id,record_id FROM alfacrm_current_records WHERE module=? AND active=1")
    .bind(module).all<{ remote_branch_id: string; record_id: string }>();
  const selected = new Set(branchIds);
  const statements = [];
  for (const row of current.results ?? []) {
    if (!selected.has(row.remote_branch_id) || seen.has(`${row.remote_branch_id}:${row.record_id}`)) continue;
    statements.push(env.DB.prepare("UPDATE alfacrm_current_records SET active=0 WHERE remote_branch_id=? AND module=? AND record_id=?")
      .bind(row.remote_branch_id, module, row.record_id));
  }
  // Entity metadata is the explicit source/scope proof. Local/manual records are never touched.
  if (module === "families" || module === "staff") {
    const entities = await env.DB.prepare("SELECT id,entity_type,metadata FROM entities WHERE source_system='ALFACRM'")
      .all<{ id: string; entity_type: string; metadata: string }>();
    for (const entity of entities.results ?? []) {
      let metadata: JsonRecord;
      try { metadata = JSON.parse(entity.metadata) as JsonRecord; } catch { continue; }
      const branch = scalar(metadata.remoteBranchId);
      const recordId = scalar(module === "families" ? metadata.alfaCustomerId : metadata.alfaTeacherId);
      const expectedTypes = module === "families" ? ["Семья", "Клиент", "Ребёнок"] : ["Сотрудник"];
      if (!selected.has(branch) || !recordId || !expectedTypes.includes(entity.entity_type) || seen.has(`${branch}:${recordId}`)) continue;
      statements.push(env.DB.prepare("UPDATE entities SET status=CASE WHEN status='Объединена' THEN status ELSE 'Архив' END,metadata=json_set(metadata,'$.identitySourceStatus','Архив'),updated_at=CURRENT_TIMESTAMP WHERE id=? AND source_system='ALFACRM'").bind(entity.id));
      if (module === "staff") statements.push(env.DB.prepare("UPDATE hr_employees SET status='Неактивен в AlfaCRM',updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(entity.id));
    }
  }
  if (module === "groups") {
    for (const row of current.results ?? []) {
      if (!selected.has(row.remote_branch_id) || seen.has(`${row.remote_branch_id}:${row.record_id}`) || !state.branchMappings[row.remote_branch_id]) continue;
      statements.push(env.DB.prepare("UPDATE education_groups SET status='Архив' WHERE id=?")
        .bind(await localGroupId(row.remote_branch_id, row.record_id)));
    }
  }
  await runBatches(statements);
}

/** Same source object in two reciprocal branch memberships; never a contact/name match. */
async function confirmSharedAlfaIdentities(rows: FetchedRecord[], module: "families" | "staff", state: AlfaState, actor: string, batchId: string, existingIds: ReadonlySet<string>) {
  const identity = await readIdentityIndex(env.DB);
  const merges = [...identity.merges];
  const observations = new Map<string, FetchedRecord[]>();
  for (const row of rows) {
    const key = scalar(row.item.id);
    if (key) observations.set(key, [...(observations.get(key) ?? []), row]);
  }
  const statements = [];
  for (const [recordId, group] of observations) {
    const branches = [...new Set(group.map(row => row.remoteBranchId))];
    if (branches.length < 2) continue;
    // Branch evidence must agree in every response. Names only veto conflicts.
    if (!group.every(row => Array.isArray(row.item.branch_ids) && branches.every(branch => (row.item.branch_ids as unknown[]).map(scalar).includes(branch)))
      || new Set(group.map(row => normalizeName(scalar(row.item.name ?? row.item.full_name)))).size !== 1
      || (module === "families" && new Set(group.map(row => isoDate(row.item.dob))).size !== 1)) continue;
    const kinds = module === "staff" ? ["Сотрудник"] : ["Семья", "Клиент", "Ребёнок"];
    for (const kind of kinds) {
      const ids = identity.cards.filter(card => {
        if (card.entityType !== kind) return false;
        let meta: JsonRecord; try { meta = JSON.parse(card.metadata); } catch { return false; }
        return branches.includes(scalar(meta.remoteBranchId)) && scalar(module === "staff" ? meta.alfaTeacherId : meta.alfaCustomerId) === recordId;
      }).map(card => card.id);
      if (ids.length !== branches.length) continue;
      // A customer ID identifies the pupil, not independently named guardians.
      if (kind === "Клиент" && new Set(group.map(row => normalizeName(scalar(row.item.legal_name ?? row.item.payer_name ?? row.item.parent_name)))).size !== 1) {
        for (const id of ids) statements.push(env.DB.prepare("UPDATE entities SET data_quality='Требует сверки' WHERE id=?").bind(id));
        statements.push(auditStatement(actor, 'identity.source_alias_deferred', { module, recordId, branches, batchId, reason: 'guardian_identity_conflict' }));
        continue;
      }
      const index = buildIdentityIndex(identity.cards, merges);
      const roots = [...new Set(ids.map(id => index.canonical(id)))];
      if (roots.length > 1 && await identityHasAccessBindings(env.DB, roots.flatMap(id => index.members(id)))) {
        for (const id of roots) statements.push(env.DB.prepare("UPDATE entities SET data_quality='Требует сверки' WHERE id=?").bind(id));
        statements.push(auditStatement(actor, 'identity.source_alias_deferred', { module, recordId, branches, batchId, reason: 'existing_directory_access' }));
        continue;
      }
      // Two independently confirmed identities cannot be joined by an automatic source repair.
      const anchored = roots.filter(root => index.members(root).length > 1);
      if (anchored.length > 1) continue;
      const published = roots.filter(root => existingIds.has(root));
      const survivorId = anchored[0] ?? [...(published.length ? published : roots)].sort()[0];
      for (const duplicateId of roots.filter(root => root !== survivorId)) {
        const merge = { survivorId, duplicateId };
        merges.push(merge);
        const reason = 'Один ID объекта AlfaCRM с подтверждёнными филиалами';
        statements.push(env.DB.prepare('INSERT INTO entity_merges(survivor_id,duplicate_id,reason,created_by) VALUES(?,?,?,?)').bind(survivorId, duplicateId, reason, actor));
        statements.push(env.DB.prepare("UPDATE entities SET status='Объединена' WHERE id=?").bind(duplicateId));
        statements.push(env.DB.prepare("INSERT INTO audit_events(actor,action,entity_type,entity_id,payload) VALUES(?,'identity.source_alias_confirmed','entity',?,?)")
          .bind(actor, survivorId, JSON.stringify({ ...merge, endpoint: state.endpoint, module, recordId, branches, batchId, evidence: 'reciprocal-source-branch-membership' })));
      }
    }
  }
  if (statements.length) await env.DB.batch(statements);
}

async function canonicalizeFamilies(rows: FetchedRecord[], state: AlfaState, localBranches: LocalBranch[], actor: string) {
  const branchNames = new Map(localBranches.map((branch) => [branch.id, branch.name]));
  const statements = [];
  let accepted = 0;
  let rejected = 0;
  for (const { remoteBranchId, item, statusName } of rows) {
    const studentId = scalar(item.id);
    const childName = scalar(item.name ?? item.full_name);
    const localBranchId = familyLocalBranch(state, remoteBranchId, item);
    if (!studentId || !childName || !localBranchId) { rejected += 1; continue; }
    const phone = normalizePhone(item.phone);
    const email = firstScalar(item.email).toLowerCase();
    const guardianName = scalar(item.legal_name ?? item.payer_name ?? item.parent_name);
    const matchKey = guardianName || phone ? `${normalizeName(guardianName)}|${phone}` : "";
    const familyHash = await shortHash(`${remoteBranchId}:student:${studentId}`);
    const childHash = await shortHash(`${remoteBranchId}:${studentId}`);
    const familyId = `FAM-A-${familyHash}`;
    const parentId = `CLI-A-${familyHash}`;
    const childId = `CHD-A-${childHash}`;
    const scope = branchNames.get(localBranchId) ?? localBranchId;
    const quality = guardianName ? "Импортировано из AlfaCRM" : "Требует сверки";
    const familyName = `Семья ${guardianName ? guardianName.split(/\s+/)[0] : childName.split(/\s+/)[0]}`.trim();
    const policy = customerPolicy(statusName);
    if (!policy.include) { rejected += 1; continue; }
    const common = { remoteBranchId, localBranchId, sourceLocalBranchId: state.branchMappings[remoteBranchId], alfaCustomerId: studentId, alfaSource: { module: "families", recordId: studentId },
      alfaStatusId: scalar(item.study_status_id), alfaStatusName: statusName ?? null,
      customerLifecycle: policy.lifecycle, attendanceFormat: policy.attendance };
    if (matchKey) statements.push(env.DB.prepare(`INSERT INTO alfacrm_family_merge_candidates
      (remote_branch_id,customer_id,family_entity_id,match_key,guardian_name,phone,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'Ожидает сверки',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      ON CONFLICT(remote_branch_id,customer_id) DO UPDATE SET family_entity_id=excluded.family_entity_id,match_key=excluded.match_key,guardian_name=excluded.guardian_name,phone=excluded.phone,status='Ожидает сверки',updated_at=CURRENT_TIMESTAMP`)
      .bind(remoteBranchId, studentId, familyId, matchKey, guardianName, phone));
    statements.push(
      entityUpsert(familyId, "Семья", familyName, `family:${remoteBranchId}:${familyHash}`, quality, scope, { ...common, guardianName, phone }, actor),
      entityUpsert(parentId, "Клиент", guardianName || "Представитель семьи", `guardian:${remoteBranchId}:${familyHash}`, quality, scope, { ...common, phone, email, guardianName }, actor),
      entityUpsert(childId, "Ребёнок", childName, `student:${remoteBranchId}:${studentId}`, "Импортировано из AlfaCRM", scope, {
        ...common,
        dob: isoDate(item.dob),
        phone,
        email,
        groupIds: groupIds(item),
      }, actor),
      env.DB.prepare("INSERT OR IGNORE INTO entity_links (from_entity_id,to_entity_id,relation_type,created_by) VALUES (?,?,?,?)")
        .bind(familyId, parentId, "Клиентская карточка семьи", actor),
      env.DB.prepare("INSERT OR IGNORE INTO entity_links (from_entity_id,to_entity_id,relation_type,created_by) VALUES (?,?,?,?)")
        .bind(familyId, childId, "Семья → ребёнок", actor),
    );
    for (const id of [familyId, parentId, childId]) statements.push(lineageStatement("entities", id, "families", remoteBranchId, studentId));
    if (policy.destination === 'leads') {
      const leadId = `LEAD-A-${childHash}`;
      statements.push(env.DB.prepare(`INSERT INTO sales_leads
        (id,first_click_at,source,stage,status,family_entity_id,child_entity_id,data_quality)
        VALUES (?,'','ALFACRM','Заявка','Активен',?,?,'Импортировано из AlfaCRM')
        ON CONFLICT(id) DO UPDATE SET family_entity_id=excluded.family_entity_id,child_entity_id=excluded.child_entity_id,updated_at=CURRENT_TIMESTAMP`)
        .bind(leadId, familyId, childId));
      statements.push(lineageStatement('sales_leads', leadId, 'families', remoteBranchId, studentId));
    }
    accepted += 1;
  }
  await runBatches(statements);
  return { accepted, rejected };
}

async function canonicalizeStaff(rows: FetchedRecord[], state: AlfaState, localBranches: LocalBranch[], actor: string) {
  const branchNames = new Map(localBranches.map((branch) => [branch.id, branch.name]));
  const statements = [];
  let accepted = 0;
  let rejected = 0;
  for (const { remoteBranchId, item } of rows) {
    const teacherId = scalar(item.id);
    const name = scalar(item.name ?? item.full_name);
    const localBranchId = state.branchMappings[remoteBranchId] ?? "";
    if (!teacherId || !name || !localBranchId) { rejected += 1; continue; }
    const employeeId = await localTeacherId(remoteBranchId, teacherId);
    const scope = branchNames.get(localBranchId) ?? localBranchId;
    statements.push(
      entityUpsert(employeeId, "Сотрудник", name, `teacher:${remoteBranchId}:${teacherId}`, "Импортировано из AlfaCRM", scope, {
        remoteBranchId,
        localBranchId,
        alfaTeacherId: teacherId,
        alfaSource: { module: "staff", recordId: teacherId },
        phone: normalizePhone(item.phone),
        email: firstScalar(item.email).toLowerCase(),
        sourceRole: "Педагог AlfaCRM",
      }, actor),
      env.DB.prepare(`INSERT INTO hr_employees
        (id,candidate_id,contract_id,position_id,unit,rate_minor,hire_date,status,termination_date,termination_reason,access_status,created_at,updated_at)
        VALUES (?,'','','PEDAGOG',?,0,'','Работает','','','Доступ не выдан',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET unit=excluded.unit,status='Работает',access_status=CASE WHEN hr_employees.access_status='' THEN 'Доступ не выдан' ELSE hr_employees.access_status END,updated_at=CURRENT_TIMESTAMP`)
        .bind(employeeId, scope),
    );
    statements.push(lineageStatement("entities", employeeId, "staff", remoteBranchId, teacherId));
    statements.push(lineageStatement("hr_employees", employeeId, "staff", remoteBranchId, teacherId));
    accepted += 1;
  }
  await runBatches(statements);
  return { accepted, rejected };
}

async function canonicalizeGroups(rows: FetchedRecord[], state: AlfaState, localBranches: LocalBranch[]) {
  const identities = await readIdentityIndex(env.DB);
  const statements = [];
  const programIds = new Map<string, string>();
  const selectedLocalIds = new Set(Object.values(state.branchMappings));
  for (const branch of localBranches.filter((branch) => selectedLocalIds.has(branch.id))) {
    const programId = `PRG-A-${await shortHash(branch.id)}`;
    programIds.set(branch.id, programId);
    statements.push(env.DB.prepare(`INSERT INTO education_programs
      (id,title,version,status,author_entity_id,methodist_entity_id,scope,material_ref,expected_result,source_type,created_at,updated_at)
      VALUES (?, ?, 1, 'Активна', '', '', ?, 'AlfaCRM', 'Оперативные группы и расписание из AlfaCRM', 'ALFACRM', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,scope=excluded.scope,status='Активна',updated_at=CURRENT_TIMESTAMP`)
      .bind(programId, `AlfaCRM · ${branch.name}`, branch.name));
  }
  let accepted = 0;
  let rejected = 0;
  for (const { remoteBranchId, item } of rows) {
    const groupId = scalar(item.id);
    const name = scalar(item.name);
    const localBranchId = state.educationRouting?.[`${remoteBranchId}:${groupId}`] ?? state.branchMappings[remoteBranchId] ?? "";
    if (!groupId || !name || !localBranchId) { rejected += 1; continue; }
    const teacherRemoteId = scalar(item.teacher_id) || firstTeacherId(item);
    const candidateTeacherId = teacherRemoteId ? await localTeacherId(remoteBranchId, teacherRemoteId) : "";
    const currentTeacher = candidateTeacherId ? await env.DB.prepare("SELECT id FROM entities WHERE id=? AND entity_type='Сотрудник' AND (status='Активна' OR (status='Объединена' AND json_extract(metadata,'$.identitySourceStatus')='Активна')) AND json_extract(metadata,'$.remoteBranchId')=?")
      .bind(candidateTeacherId, remoteBranchId).first<{ id: string }>() : null;
    const teacherEntityId = currentTeacher ? identities.canonical(currentTeacher.id) : "";
    const id = await localGroupId(remoteBranchId, groupId);
    const programId = programIds.get(localBranchId) ?? `PRG-A-${await shortHash(localBranchId)}`;
    statements.push(env.DB.prepare(`INSERT INTO education_groups
      (id,name,unit_entity_id,program_id,teacher_entity_id,room,status)
      VALUES (?,?,?,?,?,?,'Активна')
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,unit_entity_id=excluded.unit_entity_id,program_id=excluded.program_id,teacher_entity_id=excluded.teacher_entity_id,room=excluded.room,status='Активна'`)
      .bind(id, name, localBranchId, programId, teacherEntityId, scalar(item.room_name ?? item.room ?? item.location_name)));
    statements.push(lineageStatement("education_groups", id, "groups", remoteBranchId, groupId));
    accepted += 1;
  }
  await runBatches(statements);
  return { accepted, rejected };
}

async function syncMembershipsFromFamilyRaw(state: AlfaState, actor: string, deferredKey = state.modules.families.deferredCustomer?.key ?? '') {
  const identities = await readIdentityIndex(env.DB);
  const schoolOnly = await readAtlasSchoolOnly(env.DB);
  const conditionRows = await env.DB.prepare("SELECT state_key,state_value FROM system_runtime_state WHERE state_key LIKE 'education_conditions:%'").all<{state_key:string;state_value:string}>();
  const conditions = new Map<string, unknown>();
  for (const row of conditionRows.results) { try { conditions.set(row.state_key, JSON.parse(row.state_value)); } catch { /* fail closed */ } }
  const deferredSourceChild = deferredKey ? `CHD-A-${await shortHash(deferredKey)}` : '';
  const deferredChild = deferredSourceChild && identities.cards.some(card => card.id === deferredSourceChild)
    ? identities.canonical(deferredSourceChild) : '';
  const existing = await env.DB.prepare("SELECT s.id,s.child_entity_id,g.unit_entity_id AS branch FROM education_students s JOIN education_groups g ON g.id=s.group_id WHERE s.id LIKE 'STU-A-%'")
    .all<{ id: string; child_entity_id: string; branch: string }>();
  const selected = new Set(Object.values(state.branchMappings));
  const archive = [];
  for (const row of existing.results ?? []) {
    if (selected.has(row.branch) && identities.canonical(row.child_entity_id) !== deferredChild) archive.push(env.DB.prepare("UPDATE education_students SET status='Архив' WHERE id=?").bind(row.id));
  }
  await runBatches(archive);
  const rows = await env.DB.prepare("SELECT c.remote_branch_id,c.record_id,o.payload FROM alfacrm_current_records c JOIN alfacrm_raw_observations o ON o.id=c.observation_id WHERE c.module='families' AND c.active=1 ORDER BY c.remote_branch_id,c.record_id")
    .all<{ remote_branch_id: string; record_id: string; payload: string }>();
  const statements = [];
  for (const row of rows.results ?? []) {
    if (!state.branchMappings[row.remote_branch_id] || !sourceCustomerAllowed(schoolOnly, row.remote_branch_id, row.record_id)) continue;
    if (`${row.remote_branch_id}:${row.record_id}` === deferredKey) continue;
    let item: JsonRecord;
    try { item = JSON.parse(row.payload) as JsonRecord; } catch { continue; }
    if (alfaBranchDisposition('families', { remoteBranchId: row.remote_branch_id, item }) !== 'accepted') continue;
    const studentId = scalar(item.id) || row.record_id;
    const sourceChildId = `CHD-A-${await shortHash(`${row.remote_branch_id}:${studentId}`)}`;
    const sourceCard = identities.cards.find(card => card.id === sourceChildId);
    const sourceMetadata = sourceCard ? JSON.parse(sourceCard.metadata) as JsonRecord : {};
    const childId = identities.canonical(sourceChildId);
    // Payment conditions are a separate owner decision, never inferred from an open enquiry.
    const condition = conditions.get(educationConditionKey(childId, row.remote_branch_id));
    if (!permitsEnrollment(scalar(sourceMetadata.customerLifecycle), condition, childId, row.remote_branch_id)) continue;
    const familyId = identities.canonical(`FAM-A-${await shortHash(`${row.remote_branch_id}:student:${studentId}`)}`);
    for (const remoteGroupId of groupIds(item)) {
      const groupId = await localGroupId(row.remote_branch_id, remoteGroupId);
      const studentRowId = `STU-A-${await shortHash(`${row.remote_branch_id}:${studentId}:${remoteGroupId}`)}`;
      statements.push(env.DB.prepare(`INSERT INTO education_students
        (id,child_entity_id,family_entity_id,group_id,cabinet_status,status)
        SELECT ?,?,?,?,'Доступ не выдан','Активен' WHERE EXISTS (SELECT 1 FROM education_groups WHERE id=? AND status='Активна') AND EXISTS (SELECT 1 FROM entities WHERE id=? AND status='Активна') AND EXISTS (SELECT 1 FROM entities WHERE id=? AND status='Активна')
        ON CONFLICT(id) DO UPDATE SET child_entity_id=excluded.child_entity_id,family_entity_id=excluded.family_entity_id,group_id=excluded.group_id,status='Активен'`)
        .bind(studentRowId, childId, familyId, groupId, groupId, childId, familyId));
      statements.push(lineageStatement("education_students", studentRowId, "families", row.remote_branch_id, studentId));
    }
  }
  await runBatches(statements);
  if (statements.length) await env.DB.batch([auditStatement(actor, "integration.alfacrm_memberships_synced", { membershipsConsidered: statements.length })]);
}

async function canonicalizeLessons(rows: FetchedRecord[], state: AlfaState, actor: string) {
  const schoolOnly = await readAtlasSchoolOnly(env.DB);
  const groups = await env.DB.prepare("SELECT id,program_id FROM education_groups").all<{ id: string; program_id: string }>();
  const groupPrograms = new Map((groups.results ?? []).map((row: { id: string; program_id: string }) => [row.id, row.program_id]));
  const statements = [];
  let accepted = 0;
  let rejected = 0;
  let unresolvedGroupLinks = 0;
  const rejectionReasons = { missingGroup: 0, missingDate: 0, unknownGroup: 0 };
  for (const { remoteBranchId, item } of rows) {
    const lessonId = scalar(item.id);
    const readIds = (plural: unknown, singular: unknown): string[] | null => {
      if (plural === undefined && (singular === undefined || singular === null)) return null;
      if (plural !== undefined && !Array.isArray(plural)) throw new AlfaApiError('AlfaCRM не подтвердила связи занятия. Изменения не применены.');
      const values = Array.isArray(plural) ? plural : [singular];
      const ids = values.map(value => scalar(record(value)?.id ?? value));
      if (ids.some(id => !/^[1-9]\d*$/.test(id)) || new Set(ids).size !== ids.length) throw new AlfaApiError('AlfaCRM не подтвердила связи занятия. Изменения не применены.');
      return ids;
    };
    const remoteGroupIds = readIds(item.group_ids, item.group_id ?? record(item.group)?.id) ?? [];
    const customerIds = readIds(item.customer_ids, item.customer_id)?.filter(id => sourceCustomerAllowed(schoolOnly, remoteBranchId, id)) ?? null;
    const teacherIds = readIds(item.teacher_ids, item.teacher_id ?? record(item.teacher)?.id);
    const date = isoDate(item.date ?? item.lesson_date);
    const localBranchId = state.branchMappings[remoteBranchId] ?? "";
    // A source lesson can legitimately have no current roster. Retain its
    // fact and explicit empty/unknown links; never invent a group or student.
    if (!lessonId || !localBranchId) {
      rejected += 1; rejectionReasons.missingGroup += 1; continue;
    }
    if (!date || !Number.isFinite(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0,10)!==date) { rejected += 1; rejectionReasons.missingDate += 1; continue; }
    const destinations = await Promise.all(remoteGroupIds.map(async remoteGroupId => {
      const groupId = await localGroupId(remoteBranchId, remoteGroupId);
      return { remoteGroupId, groupId, programId: groupPrograms.get(groupId) };
    }));
    const unresolvedGroupIds = destinations.filter(destination => !destination.programId).map(destination => destination.remoteGroupId);
    unresolvedGroupLinks += unresolvedGroupIds.length;
    const factId = `ALFA-LESSON-${remoteBranchId}-${lessonId}`;
    const timeFrom = item.time_from ?? item.start_time;
    const timeTo = item.time_to ?? item.end_time;
    statements.push(env.DB.prepare(`INSERT INTO alfacrm_lesson_facts
      (id,remote_branch_id,local_branch_id,source_lesson_id,lesson_date,group_ids,unresolved_group_ids,customer_ids,teacher_ids,subject_id,room_id,source_status,scheduled_at,ends_at,payload_hash,observed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(remote_branch_id,source_lesson_id) DO UPDATE SET local_branch_id=excluded.local_branch_id,
        lesson_date=excluded.lesson_date,group_ids=excluded.group_ids,unresolved_group_ids=excluded.unresolved_group_ids,customer_ids=excluded.customer_ids,teacher_ids=excluded.teacher_ids,
        subject_id=excluded.subject_id,room_id=excluded.room_id,source_status=excluded.source_status,
        scheduled_at=excluded.scheduled_at,ends_at=excluded.ends_at,payload_hash=excluded.payload_hash,observed_at=excluded.observed_at`)
      .bind(factId,remoteBranchId,localBranchId,lessonId,date,JSON.stringify(remoteGroupIds),JSON.stringify(unresolvedGroupIds),customerIds===null?null:JSON.stringify(customerIds),teacherIds===null?null:JSON.stringify(teacherIds),
        scalar(item.subject_id)||null,scalar(item.room_id)||null,scalar(item.status)||null,
        lessonFactTimestamp(date,timeFrom),lessonFactTimestamp(date,timeTo),await hashText(JSON.stringify(item)),new Date().toISOString()));
    statements.push(lineageStatement('alfacrm_lesson_facts',factId,'lessons',remoteBranchId,lessonId));
    // The legacy group view has one teacher slot. Never choose arbitrarily
    // between multiple teachers; every source teacher remains in the fact.
    const teacherRemoteId = teacherIds?.length === 1 ? teacherIds[0] : '';
    const teacherEntityId = teacherRemoteId ? await localTeacherId(remoteBranchId, teacherRemoteId) : "";
    const currentProjectionIds: string[] = [];
    for (const { remoteGroupId, groupId, programId } of destinations) {
      if (!programId) continue;
      const id = `LES-A-${await shortHash(`${remoteBranchId}:${lessonId}${destinations.length > 1 ? `:${remoteGroupId}` : ''}`)}`;
      currentProjectionIds.push(id);
      statements.push(env.DB.prepare(`INSERT INTO education_lessons
      (id,group_id,program_id,scheduled_at,topic,teacher_entity_id,substitute_entity_id,room,status,homework,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'',?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET group_id=excluded.group_id,program_id=excluded.program_id,scheduled_at=excluded.scheduled_at,topic=excluded.topic,teacher_entity_id=excluded.teacher_entity_id,room=excluded.room,status=excluded.status,updated_at=CURRENT_TIMESTAMP`)
      .bind(
        id,
        groupId,
        programId,
        lessonTimestamp(date, item.time_from ?? item.start_time),
        scalar(item.topic ?? item.name ?? item.title) || "Занятие AlfaCRM",
        teacherEntityId,
        scalar(item.room_name ?? item.room ?? item.location_name),
        scalar(item.status) || "Импортировано",
        scalar(item.homework),
      ));
      statements.push(lineageStatement("education_lessons", id, "lessons", remoteBranchId, lessonId));
    }
    // Retain history and local homework; only retire projections owned by
    // this exact source lesson which are no longer among its group views.
    statements.push(env.DB.prepare(`UPDATE education_lessons SET status='Архив',updated_at=CURRENT_TIMESTAMP
      WHERE id IN (SELECT l.projection_id FROM alfacrm_projection_lineage l
        JOIN alfacrm_raw_observations o ON o.id=l.observation_id
        WHERE l.projection_table='education_lessons' AND o.module='lessons' AND o.remote_branch_id=? AND o.record_id=?)
      AND id NOT IN (SELECT value FROM json_each(?))`).bind(remoteBranchId,lessonId,JSON.stringify(currentProjectionIds)));
    accepted += 1;
  }
  await runBatches(statements);
  if (accepted) await env.DB.batch([auditStatement(actor, "integration.alfacrm_lessons_projected", { accepted, rejected })]);
  return { accepted, rejected, rejectionReasons, unresolvedGroupLinks };
}

async function canonicalizeSubscriptions(rows: FetchedRecord[], state: AlfaState) {
  const familyMap = await familyEntityMap(state);
  const statements = [];
  const current = new Date().toISOString();
  let accepted = 0;
  let rejected = 0;
  let invalidBalanceCount = 0;
  let subscriptionRecords = 0;
  for (const { remoteBranchId, item } of rows) {
    const customerId = scalar(item.customer_id);
    const customer = record(item.customer);
    const familyId = familyMap.get(`${remoteBranchId}:${customerId}`);
    if (!customerId || !familyId || item.source_contract !== SUBSCRIPTION_SOURCE_CONTRACT
      || item.id !== `${SUBSCRIPTION_SOURCE_CONTRACT}:${customerId}`
      || (customer && scalar(customer.id) !== customerId)) { rejected += 1; continue; }
    if (!customer) { rejected += 1; invalidBalanceCount += 1; continue; }
    // Validate the entire customer's tariff snapshot before reconciling presence.
    // Source balance is preserved verbatim: it is not a confirmed money unit.
    if (!Array.isArray(item.tariffs)) throw new AlfaApiError('AlfaCRM не подтвердила список абонементов.');
    const tariffs = item.tariffs.map(record);
    const seen = new Set<string>();
    for (const tariff of tariffs) {
      const id = scalar(tariff?.id);
      if (!tariff || !id || seen.has(id) || (tariff.customer_id !== undefined && scalar(tariff.customer_id) !== customerId))
        throw new AlfaApiError('AlfaCRM не подтвердила уникальность или владельца абонемента.');
      seen.add(id);
    }
    for (const value of tariffs) {
      const tariff = value!;
      const id = JSON.stringify([remoteBranchId, customerId, scalar(tariff.id)]);
      const sourceDate = (value: unknown) => {
        const date = isoDate(value);
        const parsed = new Date(`${date}T00:00:00Z`);
        return date && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0,10) === date ? date : null;
      };
      statements.push(env.DB.prepare(`INSERT INTO alfacrm_subscription_facts
        (id,remote_branch_id,local_branch_id,customer_id,source_tariff_id,family_entity_id,tariff_id,valid_from,valid_to,source_balance,source_payload,source_present,observed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?) ON CONFLICT(remote_branch_id,customer_id,source_tariff_id) DO UPDATE SET
        local_branch_id=excluded.local_branch_id,family_entity_id=excluded.family_entity_id,tariff_id=excluded.tariff_id,
        valid_from=excluded.valid_from,valid_to=excluded.valid_to,source_balance=excluded.source_balance,
        source_payload=excluded.source_payload,source_present=1,observed_at=excluded.observed_at`)
        .bind(id,remoteBranchId,state.branchMappings[remoteBranchId],customerId,scalar(tariff.id),familyId,
          scalar(tariff.tariff_id) || null,sourceDate(tariff.b_date),sourceDate(tariff.e_date),
          tariff.balance === undefined || tariff.balance === null ? null : JSON.stringify(tariff.balance),JSON.stringify(tariff),current));
      statements.push(lineageStatement('alfacrm_subscription_facts',id,'subscriptions',remoteBranchId,scalar(item.id)));
      subscriptionRecords += 1;
    }
    statements.push(env.DB.prepare(`UPDATE alfacrm_subscription_facts SET source_present=0
      WHERE remote_branch_id=? AND customer_id=? AND source_tariff_id NOT IN (SELECT value FROM json_each(?))`)
      .bind(remoteBranchId,customerId,JSON.stringify([...seen])));
    const balanceMinor = customerBalanceMinor(customer.balance);
    if (balanceMinor === null) { rejected += 1; invalidBalanceCount += 1; continue; }
    // Lessons are an optional, separate integer fact. Missing/invalid is unknown.
    const rawLessons = customer?.paid_lesson_count;
    const lessons = typeof rawLessons === "number" && Number.isSafeInteger(rawLessons) ? rawLessons : null;
    const payloadHash = await hashText(JSON.stringify(item));
    statements.push(env.DB.prepare(`INSERT INTO alfacrm_customer_balances
      (remote_branch_id,local_branch_id,customer_id,family_entity_id,balance_minor,paid_lesson_count,source_field,payload_hash,imported_at)
      VALUES (?,?,?,?,?,?,'Customer.balance',?,?)
      ON CONFLICT(remote_branch_id,customer_id) DO UPDATE SET
        local_branch_id=excluded.local_branch_id,family_entity_id=excluded.family_entity_id,balance_minor=excluded.balance_minor,paid_lesson_count=excluded.paid_lesson_count,
        source_field=excluded.source_field,payload_hash=excluded.payload_hash,imported_at=excluded.imported_at`)
      .bind(remoteBranchId, state.branchMappings[remoteBranchId], customerId, familyId, balanceMinor, lessons, payloadHash, current));
    statements.push(lineageStatement("alfacrm_customer_balances", JSON.stringify([remoteBranchId, customerId]), "subscriptions", remoteBranchId, scalar(item.id)));
    accepted += 1;
  }
  await runBatches(statements);
  return { accepted, rejected, invalidBalanceCount, subscriptionRecords };
}

async function canonicalizeFinance(rows: FetchedRecord[], state: AlfaState) {
  let accepted = 0;
  let rejected = 0;
  const statements = [];
  for (const { remoteBranchId, item } of rows) {
    const branch = state.branchMappings[remoteBranchId];
    const id = scalar(item.id);
    const date = isoDate(item.document_date);
    const amount = customerBalanceMinor(item.income);
    if (!branch || !/^\d+$/.test(id) || !date || amount === null) {
      rejected++;
      continue;
    }
    statements.push(env.DB.prepare(`INSERT INTO alfacrm_payment_register
      (remote_branch, payment_id, local_branch, document_date, amount_minor, customer_id, article, purpose)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(remote_branch,payment_id) DO UPDATE SET local_branch=excluded.local_branch,
      document_date=excluded.document_date, amount_minor=excluded.amount_minor,
      customer_id=excluded.customer_id, article=excluded.article, purpose=excluded.purpose`)
      .bind(remoteBranchId, id, branch, date, amount, scalar(item.customer_id),
        scalar(item.pay_item_id), scalar(item.note || item.comment || item.purpose)));
    accepted++;
  }
  await runBatches(statements);
  return { accepted, rejected, projectionBlocked: false };
}

async function familyEntityMap(state: AlfaState) {
  const rows = await env.DB.prepare("SELECT c.remote_branch_id,c.record_id,o.payload FROM alfacrm_current_records c JOIN alfacrm_raw_observations o ON o.id=c.observation_id WHERE c.module='families' AND c.active=1")
    .all<{ remote_branch_id: string; record_id: string; payload: string }>();
  const map = new Map<string, string>();
  for (const row of rows.results ?? []) {
    if (!state.branchMappings[row.remote_branch_id]) continue;
    let item: JsonRecord;
    try { item = JSON.parse(row.payload) as JsonRecord; } catch { continue; }
    const customerId = scalar(item.id) || row.record_id;
    map.set(`${row.remote_branch_id}:${customerId}`, `FAM-A-${await shortHash(`${row.remote_branch_id}:student:${customerId}`)}`);
  }
  return map;
}

async function readImportedCustomers(remoteBranches: string[]) {
  const schoolOnly = await readAtlasSchoolOnly(env.DB);
  const deferredKey = (await readState()).modules.families.deferredCustomer?.key;
  const rows = await env.DB.prepare("SELECT remote_branch_id,record_id FROM alfacrm_current_records WHERE module='families' AND active=1 ORDER BY remote_branch_id,record_id")
    .all<{ remote_branch_id: string; record_id: string }>();
  const selected = new Set(remoteBranches);
  return (rows.results ?? []).flatMap((row: { remote_branch_id: string; record_id: string }) => selected.has(row.remote_branch_id) && sourceCustomerAllowed(schoolOnly, row.remote_branch_id, row.record_id) && `${row.remote_branch_id}:${row.record_id}` !== deferredKey
    ? [{ remoteBranchId: row.remote_branch_id, customerId: row.record_id }]
    : []);
}

function lineageStatement(table: string, id: string, module: ModuleKey, remoteBranchId: string, recordId: string) {
  return env.DB.prepare(`INSERT INTO alfacrm_projection_lineage (projection_table,projection_id,observation_id,batch_id)
    VALUES (?, ?,
      (SELECT observation_id FROM alfacrm_current_records WHERE remote_branch_id=? AND module=? AND record_id=?),
      (SELECT o.batch_id FROM alfacrm_current_records c JOIN alfacrm_raw_observations o ON o.id=c.observation_id WHERE c.remote_branch_id=? AND c.module=? AND c.record_id=?))
    ON CONFLICT(projection_table,projection_id) DO UPDATE SET observation_id=excluded.observation_id,batch_id=excluded.batch_id`)
    .bind(table, id, remoteBranchId, module, recordId, remoteBranchId, module, recordId);
}

function entityUpsert(id: string, entityType: string, displayName: string, sourceRecordId: string, dataQuality: string, scope: string, metadata: JsonRecord, actor: string) {
  return env.DB.prepare(`INSERT INTO entities
    (id,entity_type,display_name,status,source_system,source_record_id,data_quality,scope,metadata,created_by,created_at,updated_at)
    VALUES (?,?,?,'Активна','ALFACRM',?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,
      status=CASE WHEN entities.status='Объединена' THEN 'Объединена' WHEN json_extract(entities.metadata,'$.localArchive')=1 THEN 'Архив' ELSE 'Активна' END,
      data_quality=CASE WHEN entities.display_name=excluded.display_name AND entities.scope=excluded.scope
        AND entities.status='Активна' AND NOT EXISTS (
          SELECT 1 FROM json_each(excluded.metadata) incoming
          WHERE json_extract(entities.metadata, '$.' || incoming.key) IS NOT incoming.value
        ) THEN entities.data_quality ELSE excluded.data_quality END,
      scope=excluded.scope,metadata=json_patch(entities.metadata,excluded.metadata),updated_at=CURRENT_TIMESTAMP`)
    .bind(id, entityType, displayName.slice(0, 180), sourceRecordId, dataQuality, scope, JSON.stringify({ ...metadata, identitySourceStatus: "Активна" }), actor);
}

async function readState(): Promise<AlfaState> {
  const row = await env.DB.prepare("SELECT state_value FROM system_runtime_state WHERE state_key=?")
    .bind(STATE_KEY).first<{ state_value: string }>();
  if (!row) return readLegacyDraft();
  try {
    const parsed = JSON.parse(row.state_value) as Partial<AlfaState>;
    const defaults = defaultState();
    const modules = Object.fromEntries(moduleOrder.map((key) => [key, { ...defaults.modules[key], ...(parsed.modules?.[key] ?? {}) }])) as Record<ModuleKey, ModuleState>;
    return {
      ...defaults,
      ...parsed,
      version: 1,
      connected: parsed.connected === true,
      endpoint: typeof parsed.endpoint === "string" ? parsed.endpoint : "",
      emailMasked: typeof parsed.emailMasked === "string" ? parsed.emailMasked : "",
      hasAppKey: parsed.hasAppKey === true,
      remoteBranches: Array.isArray(parsed.remoteBranches) ? parsed.remoteBranches.filter(isRemoteBranch).slice(0, 500) : [],
      branchMappings: parsed.branchMappings && typeof parsed.branchMappings === "object" ? parsed.branchMappings as Record<string, string> : {},
      modules,
    };
  } catch {
    return defaultState();
  }
}

async function readLegacyDraft(): Promise<AlfaState> {
  const state = defaultState();
  const row = await env.DB.prepare("SELECT state_value FROM system_runtime_state WHERE state_key=?")
    .bind(`integration_setup:${CONNECTION_ID}`).first<{ state_value: string }>();
  if (!row) return state;
  try {
    const setup = JSON.parse(row.state_value) as Record<string, unknown>;
    state.endpoint = normalizeEndpoint(setup.endpoint);
    const startDate = clean(setup.startDate, 10);
    state.legacyDraft = {
      remoteBranchId: clean(setup.accountScope, 80),
      localBranchId: clean(setup.branchId, 80),
      startDate: isoDate(startDate) ? startDate : "",
      dataScopes: Array.isArray(setup.dataScopes)
        ? setup.dataScopes.filter((scope): scope is string => typeof scope === "string")
          .map((scope) => clean(scope, 80)).filter(Boolean).slice(0, 30)
        : [],
    };
    state.modules.lessons.dateFrom = state.legacyDraft.startDate;
    state.modules.finance.dateFrom = state.legacyDraft.startDate;
    // No auth status, credential flags, previews, or import status from the old
    // setup are evidence of a v2api session. GET never decrypts a credential.
    return state;
  } catch {
    return defaultState();
  }
}

function defaultState(): AlfaState {
  const module = (): ModuleState => ({
    status: "not_started", previewCount: 0, importedCount: 0,
    lastPreviewAt: "", lastImportAt: "", previewToken: "", previewSignature: "",
    dateFrom: "", dateTo: "", cursor: 0, note: "",
  });
  return {
    version: 1, connected: false, endpoint: "", emailMasked: "", hasAppKey: false,
    connectedAt: "", lastCheckedAt: "", remoteBranches: [], branchMappings: {},
    modules: { families: module(), staff: module(), groups: module(), lessons: module(), subscriptions: module(), finance: module() },
  };
}

async function persistState(state: AlfaState) {
  await env.DB.prepare(`INSERT INTO system_runtime_state (state_key,state_value,updated_at)
    VALUES (?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=CURRENT_TIMESTAMP`)
    .bind(STATE_KEY, JSON.stringify(state)).run();
}

function canonicalOwner(context: RequestContext) { return context.apiRole === "OWNER" && context.auth.user.isSystemOwner; }

function invalidatePreviews(modules: AlfaState["modules"]): AlfaState["modules"] {
  return Object.fromEntries(moduleOrder.map((key) => [key, { ...modules[key], previewToken: "", previewSignature: "", cursor: 0 }])) as AlfaState["modules"];
}

async function assertMappedBranchAccess(context: ImportContext, state: AlfaState) {
  const active = await readLocalBranches();
  const activeIds = new Set(active.map((branch) => branch.id));
  if (Object.values(state.branchMappings).some((id) => !activeIds.has(id))) {
    throw new AlfaApiError("Сопоставленный филиал больше не активен. Собственник должен обновить сопоставление.", 409);
  }
  if (Object.entries(state.educationRouting ?? {}).some(([key, target]) => !mappedRemoteBranches(state).includes(key.split(':')[0]) || !Object.values(state.branchMappings).includes(target))) throw new AlfaApiError('Разнесение групп не соответствует сопоставленным филиалам. Обновите его перед загрузкой.', 409);
  if ('scheduler' in context) return;
  if (canonicalOwner(context) || context.auth.user.isAdministrative) return;
  const grants = await env.DB.prepare("SELECT branch_id FROM user_branch_access WHERE user_id=?")
    .bind(context.appUserId).all<{ branch_id: string }>();
  const allowed = new Set((grants.results ?? []).map((row: { branch_id: string }) => row.branch_id));
  if (Object.values(state.branchMappings).some((id) => !allowed.has(id))) {
    throw new AlfaApiError("Не назначены права на все выбранные филиалы интеграции.", 403);
  }
}

function publicState(state: AlfaState) { return state; }

async function readLocalBranches(): Promise<LocalBranch[]> {
  const rows = await env.DB.prepare("SELECT id,name FROM organization_branches WHERE status='Активен' ORDER BY sort_order,name")
    .all<LocalBranch>();
  return rows.results ?? [];
}

function mappedRemoteBranches(state: AlfaState) {
  const available = new Set(state.remoteBranches.map((branch) => branch.id));
  return Object.entries(state.branchMappings).filter(([remoteId, localId]) => available.has(remoteId) && Boolean(localId)).map(([remoteId]) => remoteId);
}

function dependencyError(module: ModuleKey, state: AlfaState) {
  const prerequisites: ModuleKey[] = module === 'groups' ? ['staff'] : module === 'lessons' ? ['staff', 'groups']
    : module === 'subscriptions' || module === 'finance' ? ['families'] : [];
  if (prerequisites.some(key => state.modules[key].status === 'imported' && state.modules[key].scopeContract !== ALFA_SCOPE_CONTRACT)) {
    return 'Сначала повторите полную загрузку исходных разделов с проверкой филиалов: ' + prerequisites.map(moduleTitle).join(', ');
  }
  if (module === "groups" && state.modules.staff.status !== "imported") return "Сначала загрузите сотрудников: группы должны сразу связаться с педагогами.";
  if (module === "lessons" && (state.modules.staff.status !== "imported" || state.modules.groups.status !== "imported")) return "Сначала загрузите сотрудников и группы.";
  if ((module === "subscriptions" || module === "finance") && state.modules.families.status !== "imported") return "Сначала загрузите семьи и детей.";
  return "";
}

function moduleParams(module: ModuleKey, body: Record<string, unknown>, financePreviewDateTo?: string) {
  const deferMissingStatusBranch = body.deferMissingStatusBranch;
  if (deferMissingStatusBranch !== undefined && (module !== 'families' || typeof deferMissingStatusBranch !== 'string' || !/^[1-9]\d*$/.test(deferMissingStatusBranch)))
    throw new AlfaApiError('Недопустимое исключение клиента', 400);
  const today = new Date().toISOString().slice(0, 10);
  let dateFrom = "";
  let dateTo = "";
  if (module === "lessons") {
    dateFrom = clean(body.dateFrom, 10);
    dateTo = clean(body.dateTo, 10);
    if (!isoDate(dateFrom) || !isoDate(dateTo) || dateFrom > dateTo) throw new Error("Укажите корректный период занятий");
    if (daysBetween(dateFrom, dateTo) > 370) throw new Error("Для занятий выбирайте период не более 370 дней за один импорт");
  }
  if (module === "finance") {
    dateFrom = clean(body.transitionDate ?? body.dateFrom, 10);
    dateTo = financePreviewDateTo ?? today;
    if (!isoDate(dateFrom) || isoDate(dateTo) !== dateTo || dateFrom > dateTo || dateTo > today) throw new Error("Укажите корректную дату перехода для оплат");
    if (daysBetween(dateFrom, dateTo) > 730) throw new Error("Для первичного финансового импорта выберите дату перехода не старше двух лет");
  }
  return { dateFrom, dateTo, ...(typeof deferMissingStatusBranch === 'string' ? { deferMissingStatusBranch } : {}) };
}

async function previewSignatureFor(module: ModuleKey, state: AlfaState, params: { dateFrom: string; dateTo: string }) {
  const mappings = Object.entries(state.branchMappings).sort(([left], [right]) => left.localeCompare(right));
  const sourceContract = module === 'families' ? CUSTOMER_POLICY_CONTRACT : module === "subscriptions" ? SUBSCRIPTION_SOURCE_CONTRACT : module === "finance" ? "pay-direction-unverified-v3-reconciliation" : undefined;
  return hashText(JSON.stringify({ scopeContract: ALFA_SCOPE_CONTRACT, endpoint: state.endpoint, connectedAt: state.connectedAt, module, mappings, educationRouting: Object.entries(state.educationRouting ?? {}).sort(), params, sourceContract }));
}

function alfaCrmImportEnabled() {
  const value = (env as unknown as { ALFACRM_IMPORT_ENABLED?: string }).ALFACRM_IMPORT_ENABLED?.trim().toLowerCase() ?? "";
  return ALFACRM_IMPORT_ENABLED_VALUES.has(value);
}

function moduleCompletionNote(module: ModuleKey) {
  if (module === "families") return "Семьи и дети созданы из выбранных филиалов. Межфилиальные дубли автоматически не объединялись.";
  if (module === "staff") return "Сотрудники созданы без выдачи доступов. Доступы остаются отдельным действием владельца.";
  if (module === "groups") return "Группы связаны с импортированными педагогами; членство детей восстановлено по данным AlfaCRM.";
  if (module === "lessons") return "Загружены только занятия выбранного периода.";
  if (module === "subscriptions") return "Сохранены текущие денежные остатки из карточек клиентов. Остатки занятий хранятся отдельно; исходные абонементы сохранены без пересчёта в деньги.";
  return "Сохранены только движения AlfaCRM с даты перехода. Они не добавлены в банковский ДДС, чтобы не задвоить деньги.";
}

function moduleTitle(module: ModuleKey) {
  return ({ families: "Семьи и дети", staff: "Сотрудники", groups: "Классы и группы", lessons: "Расписание и занятия", subscriptions: "Абонементы и текущие остатки", finance: "Оплаты с даты перехода" } satisfies Record<ModuleKey, string>)[module];
}

function normalizeModule(value: unknown): ModuleKey {
  const candidate = clean(value, 40) as ModuleKey;
  if (!moduleOrder.includes(candidate)) throw new Error("Неизвестный модуль AlfaCRM");
  return candidate;
}

async function requireConnectedState() {
  const state = await readState();
  if (!state.connected || !state.endpoint) throw new Error("Сначала подключите AlfaCRM");
  return state;
}

function normalizeEndpoint(value: unknown) {
  const source = clean(value, 260);
  let url: URL;
  try { url = new URL(source); } catch { throw new Error("Укажите адрес AlfaCRM, например https://arthellonew.s20.online"); }
  const hostname = url.hostname.toLowerCase();
  const allowedHost = hostname.endsWith(".alfacrm.pro") || /^[a-z0-9-]+\.s\d+\.online$/i.test(hostname);
  if (url.protocol !== "https:" || !allowedHost || url.port || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("Разрешён только HTTPS-адрес аккаунта AlfaCRM на alfacrm.pro или sNN.online без пути и параметров");
  }
  return `https://${hostname}`;
}

function cleanSecret(value: unknown, max: number, allowEmpty = false) {
  const result = typeof value === "string" ? value.trim().slice(0, max) : "";
  if (!result && allowEmpty) return "";
  if (/\s/.test(result) || /[\u0000-\u001f\u007f]/.test(result)) throw new Error("Ключ доступа содержит недопустимые символы");
  return result;
}

function listItems(value: unknown): JsonRecord[] {
  const root = record(value);
  const values = Array.isArray(value) ? value : ["items", "data", "result", "records"].map((key) => root?.[key]).find(Array.isArray);
  if (!Array.isArray(values) || values.some((item) => !record(item))) {
    throw new AlfaApiError("AlfaCRM не вернула корректный список записей. Изменения не применены.");
  }
  return values as JsonRecord[];
}

function totalItems(value: unknown) {
  const root = record(value);
  for (const key of ["total", "count"]) {
    if (root?.[key] === undefined || root[key] === null) continue;
    const raw = root[key];
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < 0) throw new AlfaApiError("AlfaCRM вернула некорректное количество записей.");
    return n;
  }
  return null;
}

function groupIds(item: JsonRecord) {
  const values = Array.isArray(item.groups) ? item.groups : Array.isArray(item.group_ids) ? item.group_ids : [];
  return [...new Set(values.map((value) => scalar(record(value)?.id ?? value)).filter(Boolean))].slice(0, 100);
}

function firstTeacherId(item: JsonRecord) {
  const teachers = Array.isArray(item.teacher_ids) ? item.teacher_ids : Array.isArray(item.teachers) ? item.teachers : [];
  const ids = [...new Set(teachers.map(value => scalar(record(value)?.id ?? value)).filter(Boolean))];
  // The OS group has one teacher slot; preserve multi-teacher evidence in raw
  // records instead of arbitrarily appointing the first person.
  return ids.length === 1 ? ids[0] : "";
}

function scalar(value: unknown): string {
  if (typeof value === "string") return value.trim().slice(0, 500);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function firstScalar(value: unknown) {
  if (Array.isArray(value)) {
    for (const item of value) { const text = scalar(item); if (text) return text; }
    return "";
  }
  return scalar(value);
}

function record(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function customerBalanceMinor(value: unknown): number | null {
  // Preserve exact hundredths of the provider's money unit. Never infer currency,
  // round extra precision, strip text, or coerce missing/invalid values to zero.
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const text = String(value).trim();
  if (!/^[+-]?(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:[.,]\d{1,2})?$/.test(text)) return null;
  const normalized = text.replace(/[ \u00a0\u202f]/g, "").replace(",", ".");
  const negative = normalized.startsWith("-");
  const [whole, fraction = ""] = normalized.replace(/^[+-]/, "").split(".");
  const minor = (BigInt(whole) * BigInt(100) + BigInt(fraction.padEnd(2, "0"))) * (negative ? BigInt(-1) : BigInt(1));
  const result = Number(minor);
  return Number.isSafeInteger(result) ? result : null;
}

function normalizePhone(value: unknown) {
  const raw = firstScalar(value);
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 11 && (digits.startsWith("7") || digits.startsWith("8"))) return `+7${digits.slice(1)}`;
  if (digits.length === 10) return `+7${digits}`;
  return digits ? `+${digits}` : "";
}

function normalizeName(value: unknown) {
  return scalar(value).toLocaleLowerCase("ru-RU").replace(/[^a-zа-яё0-9]/gi, "");
}

function isoDate(value: unknown) {
  const text = scalar(value);
  const ymd = /^(\d{4})[-.](\d{2})[-.](\d{2})/.exec(text);
  if (ymd) return `${ymd[1]}-${ymd[2]}-${ymd[3]}`;
  const dmy = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})/.exec(text);
  return dmy ? `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}` : "";
}

function lessonFactTimestamp(date: string, value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const text = scalar(value);
  // Alfa read responses include the lesson date; clocks without a zone are
  // local Moscow time, just like the existing time-only contract.
  const dated = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2}(?::\d{2})?)$/.exec(text);
  if (dated && dated[1] !== date) throw new AlfaApiError('AlfaCRM не подтвердила дату занятия. Изменения не применены.');
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(dated ? dated[2] : text);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59 || Number(match[3] ?? 0) > 59) throw new AlfaApiError('AlfaCRM не подтвердила время занятия. Изменения не применены.');
  const parsed = new Date(`${date}T${match[1].padStart(2,'0')}:${match[2]}:${match[3] ?? '00'}+03:00`);
  if (Number.isNaN(parsed.getTime()) || new Date(`${date}T00:00:00Z`).toISOString().slice(0,10) !== date) throw new AlfaApiError('AlfaCRM не подтвердила дату занятия. Изменения не применены.');
  return parsed.toISOString();
}

function lessonTimestamp(date: string, timeValue: unknown) {
  return lessonFactTimestamp(date, timeValue) ?? lessonFactTimestamp(date, '00:00:00')!;
}

function maskEmail(email: string) {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "••••";
  return `${local.slice(0, Math.min(2, local.length))}•••@${domain}`;
}

function clean(value: unknown, max: number) { return typeof value === "string" ? value.trim().slice(0, max) : ""; }

function daysBetween(from: string, to: string) {
  return Math.ceil((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

async function localTeacherId(remoteBranchId: string, teacherId: string) { return `EMP-A-${await shortHash(`${remoteBranchId}:${teacherId}`)}`; }
async function localGroupId(remoteBranchId: string, groupId: string) { return `GRP-A-${await shortHash(`${remoteBranchId}:${groupId}`)}`; }
async function shortHash(value: string) { return (await hashText(value)).slice(0, 16).toUpperCase(); }

async function hashText(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function runBatches(statements: ReturnType<typeof env.DB.prepare>[]) {
  for (let index = 0; index < statements.length; index += 40) await env.DB.batch(statements.slice(index, index + 40));
}

function auditStatement(actor: string, action: string, payload: unknown) {
  return env.DB.prepare("INSERT INTO audit_events (actor,action,entity_type,entity_id,payload) VALUES (?,?,?,?,?)")
    .bind(actor, action, "integration_connection", CONNECTION_ID, JSON.stringify(payload));
}

function isRemoteBranch(value: unknown): value is RemoteBranch {
  const row = record(value);
  return Boolean(row && scalar(row.id) && scalar(row.name));
}

function privateJson(payload: unknown, status = 200) {
  return Response.json(payload, { status, headers: { "cache-control": "no-store, max-age=0", pragma: "no-cache" } });
}

class AlfaApiError extends Error {
  constructor(message: string, readonly status = 502) { super(message); this.name = "AlfaApiError"; }
}

function safeError(error: unknown) {
  if (error instanceof AlfaApiError) return error.message;
  if (error instanceof Error) {
    const safePrefixes = ["Сначала ", "Подключение ", "Сохранённый ", "Укажите ", "Выберите ", "Разрешён ", "Для занятий", "Для первичного", "Параметры ", "Неизвестный ", "Ключ доступа"];
    if (safePrefixes.some((prefix) => error.message.startsWith(prefix))) return error.message;
  }
  return "Не удалось выполнить действие AlfaCRM. Проверьте подключение и повторите попытку.";
}
