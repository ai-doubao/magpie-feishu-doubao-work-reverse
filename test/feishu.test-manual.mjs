/**
 * 验证 importFeishu：飞书开着的情况下能否直接截出登录态。
 */
import { importFeishu } from '../lib/feishu.mjs'

const t0 = Date.now()
const result = await importFeishu()
const cost = Date.now() - t0

console.log(`\n耗时 ${cost}ms  快照方式=${result.via}`)
console.log(`profile   = ${result.profile}`)
console.log(`store     = ${result.storePath}`)
console.log(`clientInfo= ${JSON.stringify(result.clientInfo)}`)
console.log(`cookie 数 = ${result.cookies.length}`)
for (const c of result.cookies) {
  const shown = c.value.length > 52 ? `${c.value.slice(0, 36)}…(${c.value.length})` : c.value
  console.log(`  ${c.domain.padEnd(14)} ${c.name.padEnd(30)} ${shown}`)
}
const has = (n) => result.cookies.some((c) => c.name === n && c.value)
console.log('\n关键票据：')
for (const name of ['passport_access_token', 'sessionid', 'sessionid_ss', 'ttwid', 'x-flow-device-id', 'msToken']) {
  console.log(`  ${name.padEnd(24)} ${has(name) ? '✓' : '—'}`)
}
