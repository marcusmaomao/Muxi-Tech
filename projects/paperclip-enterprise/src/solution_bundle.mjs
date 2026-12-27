import { randomUUID } from 'node:crypto'
import { canonical, digest, fail, field } from './common.mjs'
import { saveAgent, saveConnector } from './agent_studio.mjs'
import { assertCompliantConnectorType } from './cn_im_adapters.mjs'
import { tiers } from './checkpoint_rules.mjs'
import { classificationMatcher, dataLevel } from './data_boundary.mjs'
import { registryRequest } from './governance_registry.mjs'
import { skillRequest, validateSkillBinding } from './skills.mjs'
import { object, policy, rejectSecrets, safeConfig } from './unified_connectors.mjs'
import { validateNodes, workflowRequest } from './workflows.mjs'

const version = 'pcx-solution-bundle/v1'
// Only definitions travel. Surrogate IDs, actors, spend, heartbeat, health,
// credentials, deployment destinations and run history belong to the tenant.
const fields = {
  agents:['agent_key','display_name','role_title','reports_to_agent_key','adapter_type','system_prompt',
    'monthly_budget_fen','permission_profile','status'],
  skills:['skill_code','name','category','description','allowed_connector_types','allowed_tools',
    'max_data_level','default_checkpoint_level','input_schema_json','status'],
  data_classifications:['field_pattern','match_mode','data_level','redaction_strategy','replacement_text','description'],
  checkpoint_rules:['action_type','channel_scope','risk_tier','require_oa_approval','description'],
  workflows:['workflow_key','display_name','industry_tag','description','status','nodes'],
  connector_skeletons:['connector_key','connector_type','display_name','mode','config_safe','redaction_policy']
}
const sections = Object.keys(fields)
const nodeFields = ['node_key','step_order','title','assigned_role','skill_code','skill_key','agent_key','connector_key',
  'max_data_level','checkpoint_tier','tool_name','estimated_cost_fen']
const settings = ['group_scope_policy','read_only','allowed_tools','max_data_level','transport_mode']
const pick = (row,names) => Object.fromEntries(names.filter(k => Object.hasOwn(row,k)).map(k => [k,row[k]]))
const mapSections = fn => Object.fromEntries(sections.map(name => [name,fn(name)]))
const valid = v => field(v) && v.trim() === v
const ok = body => ({ status:200,headers:{ 'Cache-Control':'no-store' },body })

function identity(section,row) {
  if (section === 'data_classifications') return canonical([row.field_pattern,row.match_mode])
  if (section === 'checkpoint_rules') return canonical([row.action_type,row.channel_scope])
  return row[fields[section][0]]
}

function index(section,rows) {
  const entries = new Map(rows.map(row => [identity(section,row),row]))
  if (entries.size !== rows.length) fail(400,'duplicate_bundle_entry')
  return entries
}

function shape(row,allowed) {
  for (const name of Object.keys(object(row))) {
    if (name === 'id' || name.endsWith('_id')) fail(404,'resource_not_found')
    if (!allowed.includes(name)) fail(400,'invalid_bundle_field')
  }
}

function normalize(section,input) {
  shape(input,fields[section])
  if (input.description !== undefined && typeof input.description !== 'string') fail(400,'invalid_description')
  if (section === 'data_classifications') {
    const row = { match_mode:'exact',redaction_strategy:'mask',replacement_text:'',description:'',...input }
    classificationMatcher(row.field_pattern,row.match_mode)
    dataLevel(row.data_level)
    if (!['allow','mask','remove','placeholder'].includes(row.redaction_strategy) ||
        typeof row.replacement_text !== 'string') fail(400,'invalid_redaction_strategy')
    return row
  }
  if (section === 'checkpoint_rules') {
    const row = { channel_scope:'*',require_oa_approval:false,description:'',...input }
    if (![row.action_type,row.channel_scope].every(valid) || !tiers.includes(row.risk_tier) ||
        typeof row.require_oa_approval !== 'boolean') fail(400,'invalid_checkpoint_rule')
    return row
  }
  if (!valid(identity(section,input))) fail(400,'invalid_bundle_key')
  if (section === 'skills') {
    const row = { category:'general',description:'',allowed_connector_types:[],allowed_tools:[],
      max_data_level:'L2_INTERNAL',default_checkpoint_level:'G1_LIGHT_CONFIRM',input_schema_json:{},status:'active',...input }
    if (![row.name,row.category].every(valid) || !tiers.includes(row.default_checkpoint_level) ||
        !['active','disabled'].includes(row.status)) fail(400,'invalid_skill')
    object(row.input_schema_json)
    dataLevel(row.max_data_level)
    for (const key of ['allowed_connector_types','allowed_tools']) {
      if (!Array.isArray(row[key]) || !row[key].every(valid)) fail(400,'invalid_skill_allowlist')
      row[key] = [...new Set(row[key])]
    }
    row.allowed_connector_types.forEach(assertCompliantConnectorType)
    return row
  }
  if (!valid(input.display_name)) fail(400,'invalid_field')
  if (section === 'agents') {
    const row = { reports_to_agent_key:null,system_prompt:'',monthly_budget_fen:0,permission_profile:{},status:'active',...input }
    if (!valid(row.role_title) || !['active','paused','terminated'].includes(row.status) ||
        !['codex','claude_code','openclaw','paperclip_http','mock_cli'].includes(row.adapter_type) ||
        typeof row.system_prompt !== 'string' || !Number.isSafeInteger(row.monthly_budget_fen) ||
        row.monthly_budget_fen < 0) fail(400,'invalid_agent')
    object(row.permission_profile)
    return row
  }
  if (section === 'connector_skeletons') {
    const config = safeConfig(input.config_safe ?? {},input.connector_type)
    return { ...input,mode:'mock',config_safe:pick(config,settings),redaction_policy:policy(input.redaction_policy) }
  }
  const row = { industry_tag:'general',description:'',status:'active',...input }
  if (!valid(row.industry_tag) || !['draft','active','archived'].includes(row.status) || !Array.isArray(row.nodes))
    fail(400,'invalid_workflow')
  return row
}

// Resolve the complete graph before preview or apply. A package can never bind
// to a target's unrelated row just because an exported UUID happens to match.
function resolveDefinitions(bundle) {
  const lookup = mapSections(name => index(name,bundle[name]))
  const children = Map.groupBy(bundle.agents,a => a.reports_to_agent_key)
  for (const parent of children.keys()) if (parent !== null && !lookup.agents.has(parent)) fail(404,'agent_not_found')
  const ordered = [...(children.get(null) ?? [])]
  for (const a of ordered) for (const child of children.get(a.agent_key) ?? []) ordered.push(child)
  if (ordered.length !== bundle.agents.length) fail(400,'circular_reporting_line')
  bundle.agents = ordered
  for (const workflow of bundle.workflows) {
    const input = workflow.nodes.map(n => {
      shape(n,nodeFields)
      if (n.agent_key != null && !lookup.agents.has(n.agent_key)) fail(404,'agent_not_found')
      if (n.connector_key != null && !lookup.connector_skeletons.has(n.connector_key)) fail(404,'connector_not_found')
      return { ...n,assigned_agent_id:n.agent_key,connector_id:n.connector_key }
    })
    workflow.nodes = validateNodes(input,lookup.skills).map(node => {
      const { assigned_agent_id:agent_key,connector_id:connector_key,...definition } = node
      const skill = lookup.skills.get(node.skill_code)
      // A disabled skill can still appear in a saved definition. Validate the
      // binding now and restore its disabled state before the transaction commits.
      validateSkillBinding(node,{ ...skill,status:'active' },lookup.connector_skeletons.get(connector_key))
      return { ...definition,agent_key,connector_key }
    })
  }
}

export function validateBundleImport(body) {
  rejectSecrets(body)
  const { bundle,dry_run:requested,tenant_id,...inline } = object(body)
  if (bundle !== undefined && Object.keys(inline).length) fail(400,'invalid_solution_bundle')
  const { dry_run = requested ?? false,tenant_id:target,...source } = object(bundle === undefined ? inline : bundle)
  if (typeof dry_run !== 'boolean' || (requested !== undefined && requested !== dry_run)) fail(400,'invalid_dry_run')
  if (Array.isArray(source.connector_skeletons))
    for (const row of source.connector_skeletons) assertCompliantConnectorType(object(row).connector_type)
  shape(source,['schema_version','source_tenant_label','exported_at',...sections])
  if (source.schema_version !== version || sections.some(name => !Array.isArray(source[name])) ||
      (source.source_tenant_label !== undefined && !valid(source.source_tenant_label)) ||
      (source.exported_at !== undefined && (!valid(source.exported_at) || !Number.isFinite(Date.parse(source.exported_at)))))
    fail(400,'invalid_solution_bundle')
  const definitions = mapSections(name => source[name].map(row => normalize(name,row)))
  resolveDefinitions(definitions)
  return { dry_run,bundle_sha256:digest(source),definitions }
}

async function readDefinitions(c,ctx) {
  const read = async sql => (await c.query(sql,[ctx.tenant_id])).rows
  const agents = await read(`SELECT a.*,p.agent_key AS reports_to_agent_key FROM pcx.enterprise_agent a
    LEFT JOIN pcx.enterprise_agent p ON p.tenant_id=a.tenant_id AND p.agent_id=a.reports_to_agent_id
    WHERE a.tenant_id=$1 ORDER BY a.agent_key`)
  for (const row of agents) row.monthly_budget_fen = Number(row.monthly_budget_fen)
  const { body:{ workflows } } = await workflowRequest(c,{ ...ctx,route:'listWorkflows',body:undefined })
  for (const row of workflows) row.nodes = row.nodes.map(n => pick(n,nodeFields))
  workflows.sort((a,b) => a.workflow_key.localeCompare(b.workflow_key))
  return { agents,workflows,
    skills:await read('SELECT * FROM pcx.skill_registry WHERE tenant_id=$1 ORDER BY skill_code'),
    data_classifications:await read('SELECT * FROM pcx.data_classification WHERE tenant_id=$1 ORDER BY field_pattern,match_mode'),
    checkpoint_rules:await read('SELECT * FROM pcx.checkpoint_rule WHERE tenant_id=$1 ORDER BY action_type,channel_scope'),
    connector_skeletons:await read('SELECT * FROM pcx.channel_connector WHERE tenant_id=$1 ORDER BY connector_key') }
}

async function record(c,ctx,action,sha,summary) {
  await c.query(`INSERT INTO pcx.solution_bundle_log(tenant_id,id,action,bundle_sha256,summary_json,actor)
    VALUES ($1,$2,$3,$4,$5,$6)`,[ctx.tenant_id,randomUUID(),action,sha,summary,ctx.actor])
}

async function exportBundle(c,ctx,current) {
  const bundle = { schema_version:version,exported_at:new Date().toISOString(),
    source_tenant_label:'企业方案 · ' + digest(ctx.tenant_id).slice(0,8),
    ...mapSections(name => current[name].map(row => pick(row,fields[name]))) }
  for (const row of bundle.connector_skeletons) {
    row.mode = 'mock'
    row.config_safe = pick(row.config_safe,settings)
  }
  // Apply the same deep secret and binding checks as import before recording
  // success. Legacy workflows may reference a skill that no longer exists.
  const { bundle_sha256 } = validateBundleImport({ bundle })
  await record(c,ctx,'export',bundle_sha256,mapSections(name => bundle[name].length))
  return ok(bundle)
}

async function apply(c,ctx,changes,existing) {
  const bindSkills = new Set(changes.workflows.flatMap(w => w.nodes.map(n => n.skill_code)))
  const changedSkills = new Set(changes.skills)
  const disable = []
  async function saveSkill(body) {
    const route = existing.skills.has(body.skill_code) ? 'updateSkill' : 'createSkill'
    const resource = encodeURIComponent(body.skill_code)
    const saved = await skillRequest(c,{ ...ctx,route,resource,body },null,true)
    existing.skills.set(body.skill_code,saved.body)
  }
  for (const skill of ctx.bundleImport.definitions.skills) {
    if (skill.status === 'disabled' && bindSkills.has(skill.skill_code)) {
      disable.push(skill)
      await saveSkill({ ...skill,status:'active' })
    } else if (changedSkills.has(skill)) await saveSkill(skill)
  }
  for (const row of changes.agents) {
    const reports_to_agent_id = existing.agents.get(row.reports_to_agent_key)?.agent_id ?? null
    const saved = await saveAgent(c,{ ...ctx,body:{ ...row,reports_to_agent_id } },existing.agents.get(row.agent_key))
    existing.agents.set(row.agent_key,saved)
  }
  for (const [section,route] of [['data_classifications','saveClassification'],['checkpoint_rules','saveCheckpointRule']])
    for (const body of changes[section]) await registryRequest(c,{ ...ctx,route,body },new URLSearchParams())
  for (const body of changes.connector_skeletons) {
    const saved = await saveConnector(c,{ ...ctx,body },existing.connector_skeletons.get(body.connector_key))
    existing.connector_skeletons.set(body.connector_key,saved)
  }
  for (const row of changes.workflows) {
    const current = existing.workflows.get(row.workflow_key)
    const route = current ? 'updateWorkflow' : 'createWorkflow'
    const body = { ...row,version_no:current?.version_no }
    if (current && canonical(current.nodes) === canonical(row.nodes)) delete body.nodes
    else body.nodes = row.nodes.map(n => ({ ...n,
      assigned_agent_id:existing.agents.get(n.agent_key)?.agent_id ?? null,
      connector_id:existing.connector_skeletons.get(n.connector_key)?.connector_id ?? null }))
    await workflowRequest(c,{ ...ctx,route,resource:current?.workflow_id,body })
  }
  for (const skill of disable) await saveSkill(skill)
}

export async function solutionBundleRequest(c,ctx) {
  if (ctx.route === 'listBundleLogs') {
    const { rows:logs } = await c.query(`SELECT * FROM pcx.solution_bundle_log
      WHERE tenant_id=$1 ORDER BY created_at DESC,id LIMIT 50`,[ctx.tenant_id])
    return ok({ logs })
  }
  const current = await readDefinitions(c,ctx)
  if (ctx.route === 'exportBundle') return exportBundle(c,ctx,current)
  const { definitions,dry_run,bundle_sha256 } = ctx.bundleImport
  const existing = mapSections(name => index(name,current[name]))
  const changes = mapSections(() => [])
  const preview = mapSections(name => {
    const total = definitions[name].length
    let create = 0
    for (const row of definitions[name]) {
      const before = existing[name].get(identity(name,row))
      if (!before) create++
      if (name === 'connector_skeletons' && before && before.connector_type !== row.connector_type)
        fail(409,'connector_type_conflict')
      if (!before || canonical(pick(before,fields[name])) !== canonical(row)) changes[name].push(row)
    }
    return { create,update:total - create,total }
  })
  if (dry_run) {
    await record(c,ctx,'import_dry_run',bundle_sha256,preview)
    return ok({ dry_run,bundle_sha256,preview })
  }
  await apply(c,ctx,changes,existing)
  const counts = mapSections(name => preview[name].total)
  await record(c,ctx,'import_apply',bundle_sha256,counts)
  return ok({ dry_run,applied:true,bundle_sha256,counts })
}
