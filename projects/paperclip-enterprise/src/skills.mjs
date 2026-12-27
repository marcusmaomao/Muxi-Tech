import { randomUUID } from 'node:crypto'
import { fail,field } from './common.mjs'
import { tiers } from './checkpoint_rules.mjs'
import { auditBoundary,dataLevel,denied } from './data_boundary.mjs'
import { channels,object,rejectSecrets } from './unified_connectors.mjs'

export const skillRoutes = [
  ['GET',/^\/v1\/internal\/skills$/,'listSkills'],
  ['POST',/^\/v1\/internal\/skills$/,'createSkill'],
  ['PATCH',/^\/v1\/internal\/skills\/([^/]+)$/,'updateSkill']
]

const valid = value => field(value) && value.trim() === value
const statuses = ['active','disabled']

function allowlist(values,validate) {
  if (!Array.isArray(values) || !values.every(validate)) fail(400,'invalid_skill_allowlist')
  return JSON.stringify([...new Set(values)])
}

export function validateSkillBinding(node,skill,connector) {
  if (!skill || skill.status !== 'active' || skill.skill_code !== (node.skill_code ?? node.skill_key))
    fail(422,'SKILL_NOT_REGISTERED')
  if (!node.connector_id || !node.tool_name) return
  const tools = connector?.config_safe?.allowed_tools
  if (!connector || !skill.allowed_tools.includes(node.tool_name) ||
      (tools !== undefined && (!Array.isArray(tools) || !tools.includes(node.tool_name))) ||
      (skill.allowed_connector_types.length && !skill.allowed_connector_types.includes(connector.connector_type)))
    fail(403,'TOOL_NOT_BOUND_TO_SKILL')
}

export async function skillRequest(c,ctx,params,can_manage) {
  const { tenant_id,route,person_id,body } = ctx
  let current
  if (route === 'updateSkill') {
    let code
    try { code = decodeURIComponent(ctx.resource) } catch { fail(400,'invalid_skill_code') }
    current = (await c.query('SELECT * FROM pcx.skill_registry WHERE tenant_id=$1 AND skill_code=$2',
      [tenant_id,code])).rows[0]
    if (!current) fail(404,'skill_not_found')
  }
  if (!can_manage) return denied(c,ctx,current?.id ?? 'skills','management_required')
  if (route === 'listSkills') {
    const status = params.get('status'), category = params.get('category')
    if ((status !== null && !statuses.includes(status)) || (category !== null && !valid(category)))
      fail(400,'invalid_filter')
    const { rows:skills } = await c.query(`SELECT * FROM pcx.skill_registry WHERE tenant_id=$1
      AND ($2::text IS NULL OR status=$2) AND ($3::text IS NULL OR category=$3)
      ORDER BY category,skill_code`,[tenant_id,status,category])
    return { status:200,body:{ skills,can_manage } }
  }
  rejectSecrets(body)
  if (ctx.key) rejectSecrets(ctx.key)
  if (body.id !== undefined && body.id !== current?.id) fail(404,'skill_not_found')
  const { skill_code,name,category = 'general',description = '',allowed_connector_types = [],allowed_tools = [],
    max_data_level = 'L2_INTERNAL',default_checkpoint_level = 'G1_LIGHT_CONFIRM',
    input_schema_json = {},status = 'active' } = { ...current,...body }
  if (current && skill_code !== current.skill_code) fail(409,'skill_identity_conflict')
  if (![skill_code,name,category].every(valid) || typeof description !== 'string' ||
      !statuses.includes(status) || !tiers.includes(default_checkpoint_level)) fail(400,'invalid_skill')
  const values = [tenant_id,skill_code,name,category,description,
    allowlist(allowed_connector_types,t => channels.has(t)),allowlist(allowed_tools,valid),
    dataLevel(max_data_level),default_checkpoint_level,object(input_schema_json),status]
  const { rows:[saved] } = current ? await c.query(`UPDATE pcx.skill_registry SET
    name=$3,category=$4,description=$5,allowed_connector_types=$6,allowed_tools=$7,max_data_level=$8,
    default_checkpoint_level=$9,input_schema_json=$10,status=$11,updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND skill_code=$2 RETURNING *`,values) :
    await c.query(`INSERT INTO pcx.skill_registry
      (tenant_id,skill_code,name,category,description,allowed_connector_types,allowed_tools,max_data_level,
       default_checkpoint_level,input_schema_json,status,id,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (tenant_id,skill_code) DO NOTHING RETURNING *`,[...values,randomUUID(),person_id])
  if (!saved) fail(409,'skill_code_conflict')
  await auditBoundary(c,ctx,saved.id,current ? 'updated' : 'created',{ skill_code,status })
  return { status:current ? 200 : 201,body:saved }
}

export async function seedSkills(c,ctx,templates) {
  const core = [
    ['skill.quote_collect','报价采集','销售管理','L3_CONFIDENTIAL'],
    ['skill.finance_review','财务复核','销售管理','L3_CONFIDENTIAL','G2_STRICT_SOD'],
    ['skill.customer_intent','客户意图识别','客户服务'],
    ['skill.dc_power_audit','机房供电核查','数据中心'],
    ['skill.outbound_notify','对外通知','通用']
  ].map(([skill_code,name,category,max_data_level,default_checkpoint_level]) =>
    ({ skill_code,name,category,max_data_level,default_checkpoint_level }))
  const steps = templates.flatMap(t => t.nodes.map(n => ({
    skill_code:n.skill_key,name:n.title,category:t.industry_tag,max_data_level:n.max_data_level,
    default_checkpoint_level:n.checkpoint_tier,allowed_connector_types:[t.connectors[0].connector_type],
    allowed_tools:n.tool_name ? [n.tool_name] : []
  })))
  // A repeat application retains the tenant's names, schemas and tool restrictions.
  await c.query(`INSERT INTO pcx.skill_registry AS s
    (tenant_id,id,skill_code,name,category,max_data_level,default_checkpoint_level,allowed_connector_types,allowed_tools,created_by)
    SELECT $1,gen_random_uuid()::text,skill_code,name,category,coalesce(max_data_level,'L2_INTERNAL'),
      coalesce(default_checkpoint_level,'G1_LIGHT_CONFIRM'),coalesce(allowed_connector_types,'[]'::jsonb),
      coalesce(allowed_tools,'[]'::jsonb),$2
    FROM jsonb_to_recordset($3) AS seed(skill_code text,name text,category text,max_data_level text,
      default_checkpoint_level text,allowed_connector_types jsonb,allowed_tools jsonb)
    ON CONFLICT (tenant_id,skill_code) DO UPDATE SET status='active',updated_at=clock_timestamp()
      WHERE s.status='disabled' AND s.skill_code=ANY($4::text[])`,
  [ctx.tenant_id,ctx.person_id,JSON.stringify([...core,...steps]),steps.map(n => n.skill_code)])
}
