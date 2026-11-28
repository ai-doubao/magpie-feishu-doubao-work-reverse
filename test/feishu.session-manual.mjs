/**
 * 端到端：FeishuSession 从飞书取票据 → 过 passport → 拿 launch → 出模型。
 */
import { FeishuSession } from '../lib/feishu.mjs'

const session = new FeishuSession({ profile: 'auto' })
const t0 = Date.now()
await session.ready()
console.log(`ready 耗时 ${Date.now() - t0}ms`)
console.log('uid      =', session.uid)
console.log('name     =', session.name)
console.log('bot      =', session.bot)
console.log('country  =', session.country)
console.log('clientInfo =', JSON.stringify(session.clientInfo))
console.log('import   =', JSON.stringify(session.importState))

const t1 = Date.now()
try {
  const catalog = await session.models(undefined, true)
  console.log(`\n模型菜单 ${Date.now() - t1}ms，共 ${catalog?.size ?? 0} 条，来源 ${session.catalogSource}`)
  for (const [key, entry] of catalog ?? []) {
    console.log(`  ${String(entry.name ?? key).padEnd(28)} rate=${entry.rate ?? '-'} ctx=${entry.context ?? '-'}`)
  }
} catch (e) {
  console.log('模型菜单失败：', e.message)
}
