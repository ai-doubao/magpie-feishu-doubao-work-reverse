/**
 * 从飞书客户端里截取「豆包工作」的登录态。
 *
 * 为什么单独一层：飞书把豆包工作作为内嵌页面跑在自己的 Chromium 里，登录态是
 * 一整套 passport SSO 票据（`passport_access_token` + `passport_access_platform=feishu`
 * + `ttwid` + `x-flow-device-id` + `bd_sso_hi3jfd`），而不是网页版那对
 * `sessionid` / `sessionid_ss`。票据放在飞书自己的 profile 下：
 *
 *   %APPDATA%\LarkShell\aha\users\<hash>\profile_<scene>\Network\Cookies
 *
 * 三个必须解决的问题：
 *
 *  1. **飞书开着时 Cookies 被独占锁住**（EBUSY）。普通 open / copyFile 一律失败，
 *     连 SQLite 只读都打不开。唯一可靠的办法是走卷影副本（VSS）：对系统卷做一次
 *     快照，从快照里复制文件，锁对快照不生效。这条路不需要用户退出飞书。
 *
 *  2. **登录态可能在任何 profile 里**。`aha/users/<hash>/profile_main`、
 *     `profile_explorer`、老的 `Default` / `Profile N` 都可能。不能猜，得把所有
 *     Cookies 库都拿来解一遍，按「豆包票据的完整度」打分挑最好的那份。
 *
 *  3. **票据会轮换**。飞书开着的时候会定期刷新 ttwid / msToken，`passport_access_token`
 *     也可能被换掉。所以这里每次调用都重新读盘（只读一个几十 KB 的文件），
 *     上层只要在会话失效时再走一次 `load()` 就等于自动续期。
 */
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { unprotect } from './dpapi.mjs'
import { readCookies } from './sqlite.mjs'
import { _internal } from './desktop.mjs'
import { DesktopSession } from './session.mjs'
import { loadAccount } from './vault.mjs'

const DPAPI_PREFIX = Buffer.from('DPAPI', 'ascii')

/** 飞书 / 豆包工作 的 User Data 根目录候选（按命中概率排序） */
export function feishuRootCandidates() {
  const home = homedir()
  const roaming = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  if (process.platform === 'win32') {
    return [
      join(roaming, 'LarkShell'),
      join(roaming, 'Feishu'),
      join(roaming, 'Lark'),
      join(local, 'Feishu'),
      join(local, 'Lark'),
      join(local, 'Doubao', 'User Data'),
      join(local, 'DoubaoWork', 'User Data'),
      join(roaming, 'Doubao', 'User Data'),
      join(roaming, 'DoubaoWork', 'User Data'),
    ]
  }
  if (process.platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    return [join(support, 'LarkShell'), join(support, 'Feishu'), join(support, 'Lark'), join(support, 'Doubao')]
  }
  const config = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return [join(config, 'LarkShell'), join(config, 'Feishu'), join(config, 'Lark'), join(config, 'Doubao')]
}

/** 在 User Data 根下找出所有 Cookies 库（含 Network/ 子目录的老新两种布局） */
async function findStores(root, depth = 0, out = []) {
  if (depth > 4) return out
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) }
  catch { return out }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === 'Cache' || entry.name === 'Code Cache' || entry.name === 'GPUCache') continue
    const full = join(root, entry.name)
    if (entry.name === 'Network') {
      const candidate = join(full, 'Cookies')
      if (existsSync(candidate)) out.push(candidate)
      continue
    }
    if (existsSync(join(full, 'Cookies'))) out.push(join(full, 'Cookies'))
    await findStores(full, depth + 1, out)
  }
  return out
}

/* ------------------------------------------------------------------ 快照 */

/** 用卷影副本把被独占锁住的文件复制出来（Windows） */
function shadowCopy(source, destination) {
  const drive = source.slice(0, 2) // "C:"
  const quote = (s) => s.replace(/'/g, "''")
  const script = [
    "$ErrorActionPreference='Stop'",
    `$src='${quote(source)}'`,
    `$dst='${quote(destination)}'`,
    `$c=(Get-WmiObject -List Win32_ShadowCopy).Create('${drive}\\','ClientAccessible')`,
    'if($c.ReturnValue -ne 0){ exit 2 }',
    '$sc=Get-WmiObject Win32_ShadowCopy | Where-Object { $_.ID -eq $c.ShadowID }',
    'try{',
    // Copy-Item 不认 \\?\GLOBALROOT 前缀（会静默什么都不做），必须走 .NET
    '  [System.IO.File]::Copy($sc.DeviceObject + $src.Substring(2), $dst, $true)',
    '  if(-not (Test-Path $dst)){ exit 3 }',
    '} catch { exit 4 } finally { $sc.Delete() }',
  ].join('\n')

  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 60_000 },
      (error) => (error ? reject(error) : resolve()),
    )
  })
}

/**
 * 把 Cookies 库取一份可读快照。
 * 顺序：直接复制 → 直接读 → 卷影副本。前两条在飞书开着时必然 EBUSY，
 * 留着是为了飞书没开的时候少一次 WMI 调用。
 */
async function snapshotStore(source, workDir) {
  const snapshot = join(workDir, `Cookies-${createHash('sha1').update(source).digest('hex').slice(0, 8)}`)
  const lockCodes = new Set(['EBUSY', 'EPERM', 'EACCES'])
  const errors = []

  try {
    await copyFile(source, snapshot)
    return { snapshot, via: 'copy' }
  } catch (error) {
    errors.push(`copy:${error.code}`)
    if (!lockCodes.has(error.code)) throw error
  }
  try {
    await writeFile(snapshot, await readFile(source))
    return { snapshot, via: 'read' }
  } catch (error) {
    errors.push(`read:${error.code}`)
  }
  if (process.platform === 'win32') {
    try {
      await shadowCopy(source, snapshot)
      return { snapshot, via: 'vss' }
    } catch (error) {
      errors.push(`vss:${error.code || error.message}`)
    }
  }
  const hint = process.platform === 'win32'
    ? '\n\n两条路：\n  1. 用管理员身份运行一次（读锁定文件需要卷影副本权限）；\n  2. 或者先退出飞书，再点一次「接入飞书」。'
    : '\n\n请先退出飞书客户端再重试。'
  throw new Error(`飞书正开着，Cookies 文件被独占（${errors.join(' / ')}）。${hint}`)
}

/* ------------------------------------------------------------------ 解密 */

let keyCache
async function masterKey(userDataDir) {
  if (keyCache?.dir === userDataDir) return keyCache.key
  const statePath = join(userDataDir, 'Local State')
  let state
  try { state = JSON.parse(await readFile(statePath, 'utf8')) }
  catch (cause) {
    if (cause.code === 'ENOENT') throw new Error(`${userDataDir} 下没有 Local State，不是有效的飞书数据目录。`)
    throw new Error(`读 ${statePath} 失败：${cause.message}`)
  }
  const encoded = state?.os_crypt?.encrypted_key
  if (!encoded) throw new Error('Local State 里没有 os_crypt.encrypted_key。')
  const raw = Buffer.from(encoded, 'base64')
  if (!raw.subarray(0, 5).equals(DPAPI_PREFIX)) throw new Error('encrypted_key 不是 DPAPI 格式。')
  const key = await unprotect(raw.subarray(5))
  if (key.length !== 32) throw new Error(`主密钥长度异常：${key.length} 字节。`)
  keyCache = { dir: userDataDir, key }
  return key
}

/* ---------------------------------------------------------------- 打分 */

/** 豆包票据的权重：能直接换出会话的排最前 */
const TICKET_WEIGHT = {
  passport_access_token: 100,
  sessionid: 90,
  sessionid_ss: 90,
  'x-flow-device-id': 20,
  ttwid: 20,
  msToken: 10,
  bd_sso_hi3jfd: 10,
  passport_csrf_token: 5,
}

/** 读一个库，解出所有豆包相关 Cookie */
async function cookiesFromStore(storePath, userDataDir, workDir) {
  const { snapshot, via } = await snapshotStore(storePath, workDir)
  for (const suffix of ['-wal', '-shm']) {
    try { await copyFile(`${storePath}${suffix}`, `${snapshot}${suffix}`) } catch { /* 没有就算了 */ }
  }
  const key = await masterKey(userDataDir)
  const { rows } = await readCookies(snapshot)

  const cookies = []
  for (const row of rows) {
    const host = String(row.host || '')
    if (!/(^|\.)doubao\.com$/.test(host) && !/(^|\.)bytedance\.com$/.test(host)) continue
    let value = String(row.value || '')
    if (!value && row.encrypted?.length) {
      for (const candidate of [host, host.replace(/^\./, ''), `.${host.replace(/^\./, '')}`]) {
        try {
          const decrypted = _internal.decryptValue(key, Buffer.from(row.encrypted), candidate)
          if (decrypted) { value = decrypted; break }
        } catch { /* 换下一个候选 */ }
      }
    }
    if (!value) continue
    cookies.push({
      name: String(row.name),
      value,
      domain: host.replace(/^\./, ''),
      path: row.path || '/',
      expires: row.expires || 0,
      secure: Boolean(row.secure),
      httpOnly: Boolean(row.httpOnly),
    })
  }
  return { cookies, via, snapshot }
}

function score(cookies) {
  let total = 0
  const names = new Set()
  for (const cookie of cookies) {
    if (names.has(cookie.name)) continue
    names.add(cookie.name)
    total += TICKET_WEIGHT[cookie.name] ?? 0
  }
  return total
}

/* ------------------------------------------------------------------ 入口 */

/**
 * 从飞书客户端读取豆包工作登录态。
 *
 * @param {object} options
 * @param {string} [options.userDataDir] 指定飞书 User Data 根（留空自动找）
 * @param {string} [options.profile] 指定 profile 子路径（留空自动挑票据最全的）
 * @returns {{profile, cookies, clientInfo, clientVersion, source, storePath, via}}
 */
export async function importFeishu({ userDataDir, profile } = {}) {
  const roots = userDataDir ? [userDataDir] : feishuRootCandidates()
  const workDir = await mkdtemp(join(tmpdir(), 'magpie-feishu-'))
  const attempts = []
  const candidates = []

  try {
    for (const root of roots) {
      if (!existsSync(root)) continue
      const stores = await findStores(root)
      for (const store of stores) {
        // profile 过滤：允许用户只认某个子路径
        if (profile && profile !== 'auto' && !store.includes(profile)) continue
        try {
          const { cookies, via } = await cookiesFromStore(store, root, workDir)
          const value = score(cookies)
          attempts.push(`${store} → ${cookies.length} 条，得分 ${value}（${via}）`)
          if (cookies.length) candidates.push({ root, store, cookies, via, score: value })
        } catch (error) {
          attempts.push(`${store} → ${error.message}`)
        }
      }
    }

    if (!candidates.length) {
      throw new Error(
        '没在飞书里找到豆包工作的登录数据。已经找过这些位置：\n' +
        (attempts.length ? attempts.map((line) => `  ${line}`).join('\n') : '  （一个数据目录都没找到）') +
        '\n\n请确认：\n  1. 飞书已安装、已登录，并且打开过「豆包工作」页面；\n' +
        '  2. 如果飞书装在别处，把它的 User Data 目录填进来。',
      )
    }

    candidates.sort((a, b) => b.score - a.score)
    const best = candidates[0]
    const relative = best.store.slice(best.root.length + 1).replace(/[\\/](Network[\\/])?Cookies$/, '')
    const clientInfo = await readClientIdentity(dirname(best.store))

    return {
      profile: relative || 'auto',
      cookies: best.cookies,
      clientInfo,
      clientVersion: '',
      source: 'feishu',
      storePath: best.store,
      via: best.via,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

/** 设备标识：x-flow-device-id 就在 Cookie 里，web_id / tea_uuid 去 leveldb 捞 */
async function readClientIdentity(networkDir) {
  const profileDir = dirname(networkDir)
  const tokens = await findTeaCache(join(profileDir, 'Local Storage', 'leveldb'))
  return {
    deviceId: '',
    webId: tokens?.web_id != null ? String(tokens.web_id) : '',
    teaUuid: tokens?.user_unique_id != null ? String(tokens.user_unique_id) : '',
  }
}

/** 复用 desktop.mjs 里那段 leveldb 扫描 */
async function findTeaCache(dir) {
  try { return await _internal.findTeaCache(dir) } catch { return undefined }
}

/* ------------------------------------------------------------ 会话与续期 */

/**
 * 飞书源的会话。
 *
 * 和「从客户端读一次就存进保管库」的区别在于**续期**：
 *
 *  - 每 `FEISHU_TTL`（默认 10 分钟）重新走一次 `importFeishu()`，也就是重新做
 *    卷影副本读盘。飞书开着时 ttwid / msToken 会周期性轮换，`passport_access_token`
 *    也可能被换，重读一次就等于续上新的那套。
 *  - 服务端判 `login invalid` 时父类会把 `readyAt` 清零，下一次 `ready()` 立刻
 *    重读盘，不需要用户点任何东西。
 *  - 飞书关掉 / 卷影失败时回落到保管库里存的那份，凭据没过期就继续能用；
 *    这样「关掉飞书」不等于「插件失效」。
 */
const FEISHU_TTL = (() => {
  const raw = Number(process.env.DOUBAO_FEISHU_REFRESH_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60_000
})()

export class FeishuSession extends DesktopSession {
  constructor(binding, options) {
    super(binding, options)
    this.lastImportAt = 0
    this.lastImportVia = ''
    this.lastImportError = ''
  }

  /** 每次都实时读飞书；读不到再退回保管库 */
  async load() {
    try {
      const live = await importFeishu({
        userDataDir: this.binding.userDataDir || undefined,
        profile: this.binding.profile && this.binding.profile !== 'auto' ? this.binding.profile : undefined,
      })
      this.lastImportAt = Date.now()
      this.lastImportVia = live.via
      this.lastImportError = ''
      // profile 只用于展示，真实位置每次都可能是不同的 profile
      this.profile = live.profile
      return live
    } catch (error) {
      this.lastImportError = String(error?.message || error).slice(0, 400)
      if (!this.binding.uid) throw error
      const saved = await loadAccount(this.binding.uid)
      return {
        profile: saved.profile || 'vault',
        cookies: saved.cookies,
        clientInfo: saved.clientInfo,
        clientVersion: saved.clientVersion,
        source: 'vault',
      }
    }
  }

  /** 比父类更长的 TTL：读一次卷影要 2~3 秒，不该每 60 秒来一遍 */
  async ready(signal) {
    signal?.throwIfAborted()
    if (this.readyAt && Date.now() - this.readyAt < FEISHU_TTL) return
    this.pending ??= this.initialize().finally(() => { this.pending = undefined })
    await this.pending
    signal?.throwIfAborted()
  }

  /** 诊断用：这次会话的凭据是从哪来的、什么时候取的 */
  get importState() {
    return {
      at: this.lastImportAt ? new Date(this.lastImportAt).toISOString() : '',
      via: this.lastImportVia,
      ttl: FEISHU_TTL,
      error: this.lastImportError,
    }
  }
}

export const _feishuInternal = { findStores, snapshotStore, cookiesFromStore, score, shadowCopy }
