// 年末調整モジュールの Firebase(RTDB) データアクセス。
// すべて rooms/{roomKey}/nenmatsu/{yearId}/... 配下に保存（合言葉ルームでスコープ）。
// 顧問先（会社）は仕訳作成と共有の顧問先リスト（aiocr-shiwake/_global/clients_v2）を参照して紐づける。

import { getDb, serverNow } from '@/core/firebase'
import { roomKey, modulePath } from '@/core/room'
import { normalizeBirth, extractPostal, extractDependents, extractSpouse, extractSelfStatus } from './jdl-csv'
import { normalizeDeclaration } from './declaration'

export const NENMATSU_KEY = 'nenmatsu'

/** 生年月日など照合値を一方向ハッシュ化するための SHA-256（16進）。 */
export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input)
  const buf = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

export interface SharedClient {
  id: string
  name: string
  code?: string
}

export interface NenmatsuEmployee {
  id: string // 社員コード由来の安定ID
  code: string
  lastName: string
  firstName: string
  kanaLast: string
  kanaFirst: string
  birth: string // 正規化済み YYYY-MM-DD（照合用）。空なら未取得
  birthRaw: string // CSVの生の値
  address?: string // 住所（取込内容確認用）
  rawCells?: string[] // CSVの行データ（列番号で内容を確認するため）
  /** CSVの何行目だったか（0始まり）。事務所側のマル扶Excelを会計ソフトと同じ並びで出すため。
   *  公開名簿（従業員のスマホ）には載せない＝スマホの並びはフリガナ順のまま */
  csvOrder?: number
  isNewHire?: boolean
}

/** CSVの並び順（マル扶Excel用）。csvOrder の無い取込（この項目を足す前の取込）は社員コードの数字順で代用する */
export function byCsvOrder(a: NenmatsuEmployee, b: NenmatsuEmployee): number {
  if (a.csvOrder != null && b.csvOrder != null) return a.csvOrder - b.csvOrder
  return String(a.code || '').localeCompare(String(b.code || ''), undefined, { numeric: true })
}

/** 公開名簿（従業員ページが読む）に載せる最小限の情報。
 *  【厳守】生年月日・住所・CSV生データなどの平文PIIは載せない。
 *  本人確認は生年月日の SHA-256 ハッシュ（birthHash）との照合で行う。 */
export interface PublicEmployee {
  id: string
  code: string
  lastName: string
  firstName: string
  kanaLast: string
  kanaFirst: string
  birthHash: string // SHA-256(正規化生年月日)。空＝生年月日未取得（照合スキップ）
  isNewHire?: boolean
}

export interface NenmatsuCompany {
  clientId: string
  code: string
  name: string
  token: string // 従業員向けURLのトークン
  registeredAt: string
  employeeCount?: number
  deadline?: string // 提出期限 YYYY-MM-DD（会社別の上書き。未設定なら年度の既定期限）
  digest?: boolean // 提出状況のまとめメール（tools/nenmatsu-digest）に載せる
  retiredCount?: number // 当年に退職した従業員の数（未提出に数えない。一覧の表示用）
}

async function dbfns() {
  const db = await getDb()
  const m = await import('firebase/database')
  return { db, ...m }
}

/**
 * 1回読む（つながるまで待って、だめなら数回やり直す）。
 *
 * スマホでカメラを開くとブラウザのタブが一時停止し、データベースとの接続が切れる。
 * 戻った直後の get() は再接続を待たずに「Client is offline」で失敗することがあり、
 * 年調の送信が「前回の提出内容を確認できませんでした」で止まっていた（端末によって起きる）。
 */
async function getRobust(path: string): Promise<unknown> {
  const { db, ref, get, onValue, goOnline } = await dbfns()
  let lastErr: unknown = null
  for (let i = 0; i < 4; i++) {
    try {
      return (await get(ref(db, path))).val()
    } catch (e) {
      lastErr = e
      console.warn('[nenmatsu] read retry', i + 1, e)
    }
    try { goOnline(db) } catch { /* ignore */ }
    // つながるのを最大8秒待つ（つながったらすぐ次へ）
    await new Promise<void>((resolve) => {
      let done = false
      let unsub: (() => void) | null = null
      const finish = () => { if (done) return; done = true; clearTimeout(timer); if (unsub) unsub(); resolve() }
      const timer = setTimeout(finish, 8000)
      unsub = onValue(ref(db, '.info/connected'), (s) => { if (s.val() === true) setTimeout(finish, 300) })
      if (done && unsub) unsub()
    })
  }
  throw lastErr
}

/** 共有の顧問先リスト（仕訳作成と共通）を読み込む */
export async function loadSharedClients(): Promise<SharedClient[]> {
  const rk = await roomKey()
  const { db, ref, get } = await dbfns()
  const snap = await get(ref(db, `rooms/${rk}/aiocr-shiwake/_global/clients_v2`))
  const val = snap.val() || {}
  return Object.values(val)
    .map((c: any) => ({ id: c.id, name: c.name, code: c.code }))
    .filter((c: SharedClient) => c && c.id && c.name)
    .sort((a, b) => (a.code || '').localeCompare(b.code || '', 'ja', { numeric: true }))
}

/** 既存の全登録会社の公開名簿を最新仕様（生年月日ハッシュ化・住所等のPII非公開）で再発行する。
 *  旧仕様（平文PIIを公開）で発行済みの名簿を安全な形へ移行し、生年月日ハッシュも付け直す。
 *  戻り値: 全社成功なら true（呼び出し側は false のとき移行完了フラグを立てないこと）。 */
export async function republishRosters(yearId: string): Promise<boolean> {
  const companies = await loadCompanies(yearId)
  let ok = true
  for (const comp of Object.values(companies)) {
    if (!comp || !comp.token) continue
    try {
      const employees = await loadEmployees(yearId, comp.clientId)
      await publishRoster(yearId, comp, employees)
    } catch { ok = false /* 失敗分は次回リトライ（フラグを立てない） */ }
  }
  return ok
}

/** 顧問先削除の purge キュー処理（nenmatsu/_purgeQueue/{clientId} = { years: {yearId: token|''}, at }）。
 *  komon（iframe内・Storage SDKなし）は削除時にキュー登録のみ行い、Storage を消せる
 *  事務所側のこの画面が、公開データ＋提出画像（Storage）＋従業員名簿＋旧形式提出を確実に削除する。
 *  【開発ルール】公開トークン/Storage を持つモジュールは必ずこの方式で削除する（RTDBのみの削除は禁止）。 */
export async function processNenmatsuPurgeQueue(): Promise<number> {
  const { db, ref, get, remove } = await dbfns()
  const qPath = await modulePath(NENMATSU_KEY, '_purgeQueue')
  const snap = await get(ref(db, qPath))
  const entries = (snap.val() as Record<string, { years?: Record<string, string>; at?: number }> | null) || {}
  let done = 0
  for (const [cid, e] of Object.entries(entries)) {
    try {
      const years = e?.years || {}
      for (const [yearId, token] of Object.entries(years)) {
        // 1) 公開領域: 提出画像Storage → 公開サブツリー
        if (token) {
          try {
            const pub = ((await get(ref(db, publicPath(token, 'submissions')))).val() as Record<string, SubmissionRecord>) || {}
            const { st, ref: sref, deleteObject } = await storageFns()
            for (const rec of Object.values(pub)) {
              for (const p of rec?.paths || []) { try { await deleteObject(sref(st, p)) } catch { /* ignore */ } }
            }
          } catch { /* ignore */ }
          try { await remove(ref(db, publicPath(token))) } catch { /* ignore */ }
        }
        // 2) 旧形式提出（rooms側）: Storage → ノード
        try {
          const legacyPath = await modulePath(NENMATSU_KEY, yearId, 'submissions', cid)
          const legacy = ((await get(ref(db, legacyPath))).val() as Record<string, SubmissionRecord>) || {}
          const { st, ref: sref, deleteObject } = await storageFns()
          for (const rec of Object.values(legacy)) {
            for (const p of rec?.paths || []) { try { await deleteObject(sref(st, p)) } catch { /* ignore */ } }
          }
          await remove(ref(db, legacyPath))
        } catch { /* ignore */ }
        // 3) 従業員名簿（生年月日・住所等PII）と会社ノード
        try { await remove(ref(db, await modulePath(NENMATSU_KEY, yearId, 'employees', cid))) } catch { /* ignore */ }
        try { await remove(ref(db, await modulePath(NENMATSU_KEY, yearId, 'retired', cid))) } catch { /* ignore */ }
        try { await remove(ref(db, await modulePath(NENMATSU_KEY, yearId, 'companies', cid))) } catch { /* ignore */ }
      }
      await remove(ref(db, `${qPath}/${cid}`))
      done++
    } catch { /* 失敗分はキューに残し、次回開いたときに再試行 */ }
  }
  return done
}

// ===== 提出期限（年度の既定＋会社別上書き） =====

/** 年度の既定提出期限（YYYY-MM-DD、未設定は ''） */
export async function loadDefaultDeadline(yearId: string): Promise<string> {
  const { db, ref, get } = await dbfns()
  const snap = await get(ref(db, await modulePath(NENMATSU_KEY, yearId, 'settings', 'defaultDeadline')))
  return (snap.val() as string) || ''
}

/** 年度の既定提出期限を保存し、全社の公開名簿へ反映する */
export async function saveDefaultDeadline(yearId: string, deadline: string): Promise<void> {
  const { db, ref, set } = await dbfns()
  await set(ref(db, await modulePath(NENMATSU_KEY, yearId, 'settings', 'defaultDeadline')), deadline || null)
  await republishRosters(yearId)
}

/** 会社別の提出期限を設定（deadline='' で既定に戻す）。公開名簿へも反映する */
export async function setCompanyDeadline(yearId: string, clientId: string, deadline: string): Promise<void> {
  const { db, ref, get, update } = await dbfns()
  const compPath = await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)
  await update(ref(db, compPath), { deadline: deadline || null })
  const comp = (await get(ref(db, compPath))).val() as NenmatsuCompany | null
  if (comp && comp.token) {
    try { await publishRoster(yearId, comp, await loadEmployees(yearId, clientId)) } catch { /* ignore */ }
  }
}

/** 提出状況のまとめメールに載せるか（毎朝7時・11/15〜12/20。1社も選ばれていなければ全社を載せる） */
export async function setCompanyDigest(yearId: string, clientId: string, on: boolean): Promise<void> {
  const { db, ref, update } = await dbfns()
  await update(ref(db, await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)), { digest: on || null })
}

/** 当年に退職した従業員（年度×会社。empId → 印を付けた日時）。
 *  名簿は前年のCSV（JDL）から作るので、年の途中で退職した人も名簿に残り、いつまでも「未提出」になってしまう。
 *  事務所が「退職」に印を付けた人は、未提出の数・未提出者のコピー・確認シート・チェック表・まとめメールから外す。
 *  名簿（employees）とは別に持つ（CSVを取り込み直すと名簿は丸ごと置き換わるため。社員コード由来のIDなので印は残る） */
export async function loadRetired(yearId: string, clientId: string): Promise<Record<string, string>> {
  const { db, ref, get } = await dbfns()
  return ((await get(ref(db, await modulePath(NENMATSU_KEY, yearId, 'retired', clientId)))).val() as Record<string, string>) || {}
}

/** 退職の印を付ける／外す。会社ノードの retiredCount も更新し、新しい件数を返す */
export async function setRetired(yearId: string, clientId: string, empId: string, on: boolean): Promise<number> {
  const { db, ref, set, update } = await dbfns()
  await set(ref(db, await modulePath(NENMATSU_KEY, yearId, 'retired', clientId, empId)), on ? new Date().toISOString() : null)
  const n = Object.keys(await loadRetired(yearId, clientId)).length
  await update(ref(db, await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)), { retiredCount: n || null })
  return n
}

/** 有効な提出期限（会社別上書き ＞ 年度既定） */
export function effectiveDeadline(company: NenmatsuCompany | null, defaultDeadline: string): string {
  return company?.deadline || defaultDeadline || ''
}

/** 年度の登録会社一覧 */
export async function loadCompanies(yearId: string): Promise<Record<string, NenmatsuCompany>> {
  const { db, ref, get } = await dbfns()
  const path = await modulePath(NENMATSU_KEY, yearId, 'companies')
  const snap = await get(ref(db, path))
  return (snap.val() as Record<string, NenmatsuCompany>) || {}
}

/** 会社を年末調整に登録（トークンを発行） */
export async function registerCompany(
  yearId: string,
  client: SharedClient,
): Promise<NenmatsuCompany> {
  const { db, ref, get, set } = await dbfns()
  const path = await modulePath(NENMATSU_KEY, yearId, 'companies', client.id)
  const existing = (await get(ref(db, path))).val() as NenmatsuCompany | null
  if (existing && existing.token) return existing
  const company: NenmatsuCompany = {
    clientId: client.id,
    code: client.code || '',
    name: client.name,
    token: randomToken(),
    registeredAt: new Date().toISOString(),
  }
  await set(ref(db, path), company)
  // 公開名簿の枠を作成（名簿は従業員CSV取込時・リンク発行時に更新される）
  try { await publishRoster(yearId, company, await loadEmployees(yearId, client.id)) } catch { /* ignore */ }
  return company
}

export async function unregisterCompany(yearId: string, clientId: string): Promise<void> {
  const { db, ref, get, remove } = await dbfns()
  const path = await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)
  // 公開領域（名簿PII・提出データ）と提出画像の Storage も削除する。
  // これをしないと、登録解除後も旧トークンの保持者が全従業員の名簿（生年月日・住所）や
  // 提出画像を読めてしまう。
  try {
    const comp = (await get(ref(db, path))).val() as NenmatsuCompany | null
    if (comp && comp.token) {
      try {
        const subs = await loadSubmissions(yearId, clientId)
        const { st, ref: sref, deleteObject } = await storageFns()
        for (const rec of Object.values(subs)) {
          for (const p of rec.paths || []) {
            try { await deleteObject(sref(st, p)) } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      try { await remove(ref(db, publicPath(comp.token))) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  try { await remove(ref(db, await modulePath(NENMATSU_KEY, yearId, 'retired', clientId))) } catch { /* ignore */ }
  await remove(ref(db, path))
}

/** 従業員リストを保存（CSV取込結果） */
export async function saveEmployees(
  yearId: string,
  clientId: string,
  employees: NenmatsuEmployee[],
): Promise<void> {
  const { db, ref, set, update, get } = await dbfns()
  const map: Record<string, NenmatsuEmployee> = {}
  employees.forEach((e) => (map[e.id] = e))
  const empPath = await modulePath(NENMATSU_KEY, yearId, 'employees', clientId)
  await set(ref(db, empPath), map)
  const compPath = await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)
  await update(ref(db, compPath), { employeeCount: employees.length })
  // 従業員向け公開データ（token配下）にも名簿を反映
  const comp = (await get(ref(db, compPath))).val() as NenmatsuCompany | null
  if (comp && comp.token) await publishRoster(yearId, comp, employees)
}

export async function loadEmployees(
  yearId: string,
  clientId: string,
): Promise<NenmatsuEmployee[]> {
  const { db, ref, get } = await dbfns()
  const path = await modulePath(NENMATSU_KEY, yearId, 'employees', clientId)
  const snap = await get(ref(db, path))
  const val = (snap.val() as Record<string, NenmatsuEmployee>) || {}
  return Object.values(val)
}

/** 従業員向けアップロードURL。
 *  【重要】roomKey(rk) は絶対に含めない。rk はルーム全データ（顧問先・相続等）への鍵になるため、
 *  外部（顧問先の従業員）に渡るURLには、会社ごとのランダムトークン(t)のみを載せる。
 *  従業員側は nenmatsu-public/{token} 配下だけを読み書きする。 */
export async function buildUploadUrl(yearId: string, company: NenmatsuCompany): Promise<string> {
  // リンク発行時に公開名簿を最新化しておく（従業員側はこの公開データを参照する）
  try { await publishRoster(yearId, company, await loadEmployees(yearId, company.clientId)) } catch { /* ignore */ }
  const base = process.env.NEXT_PUBLIC_BASE_PATH || ''
  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const q = new URLSearchParams({ y: yearId, t: company.token })
  return `${origin}${base}/nenmatsu-upload/?${q.toString()}`
}

/** 公開領域（従業員がアクセスする場所）のRTDBパス。token はルームとは独立の128bit乱数 */
function publicPath(token: string, ...seg: string[]): string {
  return `nenmatsu-public/${token}${seg.length ? '/' + seg.join('/') : ''}`
}

/** 会社の名簿を公開領域へ書き出す。
 *  【厳守】公開領域は「会社トークン1本」を全従業員が共有するため、生年月日・住所・CSV生データ等の
 *  平文PIIは載せない。本人確認に使う生年月日は SHA-256 ハッシュ（birthHash）だけを公開する。
 *  事務所側は rooms/{roomKey}/nenmatsu/... に完全な情報を保持しているため、ここは最小限で足りる。 */
export async function publishRoster(
  yearId: string,
  company: NenmatsuCompany,
  employees: NenmatsuEmployee[],
): Promise<void> {
  if (!company.token) return
  const { db, ref, set } = await dbfns()
  const map: Record<string, PublicEmployee> = {}
  for (const e of employees) {
    const norm = e.birth || normalizeBirth(e.birthRaw || '')
    const pub: PublicEmployee = {
      id: e.id,
      code: e.code,
      lastName: e.lastName,
      firstName: e.firstName,
      kanaLast: e.kanaLast,
      kanaFirst: e.kanaFirst,
      birthHash: norm ? await sha256Hex(norm) : '',
    }
    if (e.isNewHire) pub.isNewHire = true
    map[e.id] = pub
  }
  // 提出期限（会社別上書き ＞ 年度既定）も公開する（従業員ページの期限表示用。PIIではない）
  let deadline = company.deadline || ''
  if (!deadline) {
    try { deadline = await loadDefaultDeadline(yearId) } catch { /* ignore */ }
  }
  await set(ref(db, publicPath(company.token, 'roster')), {
    name: company.name,
    yearId,
    deadline: deadline || null,
    employees: map,
  })
  // CSVから作った初期表示用データを従業員ごとに公開する。
  // 【注意】名簿（roster）には住所などの平文PIIを載せない方針なので、従業員ごとの別ノードに置き、
  // 従業員ページは本人確認が済んだ自分の分だけを読む（今年の提出内容と同じ公開範囲）。
  const pre: Record<string, CsvPrefill> = {}
  for (const e of employees) {
    const v = prefillFromCsv(e)
    if (hasCsvPrefill(v)) pre[e.id] = v
  }
  try {
    await set(ref(db, publicPath(company.token, 'pre')), Object.keys(pre).length ? pre : null)
  } catch (err) { console.error('[nenmatsu] 初期表示用データの公開に失敗', err) }
  // 前年の申告内容も一緒に公開する（従業員ページで前年と見比べられるように）
  try { await publishPrevDeclarations(yearId, company) } catch { /* 失敗しても名簿の公開は成立させる */ }
}

/** 取り込んだCSV（JDLの年調データ）から、従業員ページの初期表示に使う内容を作る。
 *  JDLには前年に提出された扶養控除等申告書の内容（住所・扶養親族）が入っているので、
 *  アプリでの提出実績がない初年度でも、従業員は空欄から入力せずに確認・修正だけで済む。
 *  JDLでは配偶者は扶養者欄とは別の列（配偶者氏名など）にあるのでそこから取る。
 *  扶養者欄に続柄が妻・夫・配偶者の人がいれば、それも配偶者欄に振り分ける（申告書の様式に合わせるため）。
 *  本人の状態（障害者・寡婦／ひとり親・勤労学生）・世帯主・甲乙も前年の申告書の内容として持つ。 */
export interface CsvPrefill {
  postal: string
  address: string
  /** 本人の状態など。旧データ（この項目ができる前に公開した分）には無い */
  self?: {
    disability: string
    widow: string
    student: boolean
    householder: string
    householderRelation: string
    /** 'kou'＝甲欄 'otsu'＝乙欄 ''＝不明 */
    taxTable: string
  }
  /** income は年収（JDLには年収が無いので空。前年の合計所得は年収ではないので入れない） */
  spouse?: { name: string; kana: string; birth: string; income: string; disability?: string }
  dependents: { name: string; kana: string; relation: string; birth: string; income: string; disability?: string; kubun?: string }[]
}
export function prefillFromCsv(e: NenmatsuEmployee): CsvPrefill {
  const deps = extractDependents(e.rawCells)
  const isSpouse = (r: string) => /妻|夫|配偶/.test(r || '')
  const sp = deps.find((d) => isSpouse(d.relation))
  const spCol = extractSpouse(e.rawCells)
  const self = extractSelfStatus(e.rawCells)
  const str = (v: unknown) => String(v ?? '')
  // 【重要】Firebase は undefined を含む値の保存を拒否する（1人でも該当すると
  // その会社の公開処理ごと失敗する）。空文字に寄せ、配偶者が無いときはキー自体を作らない。
  const out: CsvPrefill = {
    postal: str(extractPostal(e.rawCells)),
    address: str(e.address),
    dependents: deps.filter((d) => !isSpouse(d.relation)).map((d) => ({
      name: str(d.name), kana: str(d.kana), relation: str(d.relation), birth: str(d.birth), income: str(d.income),
      disability: str(d.disability || '非該当'), kubun: str(d.kubun),
    })),
  }
  if (spCol) {
    out.spouse = {
      name: str(spCol.name), kana: str(spCol.kana), birth: str(spCol.birth), income: '',
      disability: str(spCol.disability),
    }
  } else if (sp) {
    out.spouse = { name: str(sp.name), kana: str(sp.kana), birth: str(sp.birth), income: str(sp.income), disability: str(sp.disability || '非該当') }
  }
  if (self) {
    out.self = {
      disability: str(self.disability), widow: str(self.widow), student: !!self.student,
      householder: str(self.householder), householderRelation: str(self.householderRelation), taxTable: str(self.taxTable),
    }
  }
  return out
}

/** CSVの初期表示用データに中身があるか（無ければ公開も比較もしない） */
export function hasCsvPrefill(v: CsvPrefill | null | undefined): boolean {
  if (!v) return false
  const s = v.self
  const selfInfo = !!s && (!!s.householder || s.disability !== '非該当' || s.widow !== '非該当' || s.student || s.taxTable === 'otsu')
  return !!(v.postal || v.address || v.spouse || (v.dependents || []).length || selfInfo)
}

/** 前年度のID（'R9' → 'R8'）。年度が1つ前に無い場合は null */
export function prevYearId(yearId: string): string | null {
  const m = /^R(\d+)$/.exec(yearId || '')
  if (!m) return null
  const n = Number(m[1]) - 1
  return n >= 1 ? `R${n}` : null
}

/**
 * 前年に提出された申告内容を、今年の公開ノードへ写す（従業員が前年と見比べられるようにするため）。
 * 従業員IDは社員コード由来で年をまたいでも同じなので、そのままキーにできる。
 *
 * 【公開範囲について】写す先は今年と同じ会社トークンの配下で、
 * すでに今年の提出内容（submissions/{empId}.declaration）が置かれている場所と同じ。
 * 同じ会社の従業員同士は提出物が相互に見える設計上のトレードオフ（CLAUDE.md）の範囲内で、
 * 新しい種類の公開は増やしていない。マイナンバーは元よりどこにも保存しない。
 */
export async function publishPrevDeclarations(
  yearId: string,
  company: NenmatsuCompany,
): Promise<void> {
  if (!company.token) return
  const prev = prevYearId(yearId)
  if (!prev) return
  const { db, ref, set } = await dbfns()
  let subs: Record<string, SubmissionRecord> = {}
  try { subs = await loadSubmissions(prev, company.clientId) } catch { return }
  const map: Record<string, { yearId: string; yearLabel: string; submittedAt: string; declaration: unknown }> = {}
  const label = `令和${prev.replace(/^R/, '')}年度`
  for (const [empId, rec] of Object.entries(subs)) {
    if (!rec || !rec.declaration) continue
    map[empId] = { yearId: prev, yearLabel: label, submittedAt: rec.submittedAt || '', declaration: rec.declaration }
  }
  await set(ref(db, publicPath(company.token, 'prev')), Object.keys(map).length ? map : null)
}

function randomToken(): string {
  const a = new Uint8Array(16)
  crypto.getRandomValues(a)
  return Array.from(a)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

// ===== 従業員側（公開ページ）：トークンのみで nenmatsu-public/{token} を読み書きする =====
// roomKey は受け取らない（外部に渡るURLへ載せないため）。

/** 事務所に登録されている内容（CSV由来）を取得（従業員ページ用・本人の分だけ） */
export async function loadPrefillPublic(
  token: string,
  empId: string,
): Promise<CsvPrefill | null> {
  if (!token || !empId) return null
  try {
    const { db, ref, get } = await dbfns()
    const v = (await get(ref(db, publicPath(token, 'pre', empId)))).val() as CsvPrefill | null
    return hasCsvPrefill(v) ? v : null
  } catch { return null }
}

/** 前年の申告内容を取得（従業員ページ用）。本人確認が済んだ従業員の分だけを読む */
export async function loadPrevDeclarationPublic(
  token: string,
  empId: string,
): Promise<{ yearLabel: string; submittedAt: string; declaration: import('./declaration').Declaration } | null> {
  if (!token || !empId) return null
  try {
    const { db, ref, get } = await dbfns()
    const v = (await get(ref(db, publicPath(token, 'prev', empId)))).val() as
      { yearLabel?: string; submittedAt?: string; declaration?: import('./declaration').Declaration } | null
    if (!v || !v.declaration) return null
    return { yearLabel: v.yearLabel || '前年', submittedAt: v.submittedAt || '', declaration: normalizeDeclaration(v.declaration)! }
  } catch { return null }
}

/** 会社名と名簿を取得（従業員ページ用）。token が無効なら null */
export async function loadCompanyPublic(
  token: string,
): Promise<{ companyName: string; yearId: string; deadline: string; employees: PublicEmployee[] } | null> {
  if (!token) return null
  const { db, ref, get } = await dbfns()
  const roster = (await get(ref(db, publicPath(token, 'roster')))).val() as
    | { name: string; yearId: string; deadline?: string; employees?: Record<string, PublicEmployee> }
    | null
  if (!roster || !roster.name) return null
  return {
    companyName: roster.name,
    yearId: roster.yearId || '',
    deadline: roster.deadline || '',
    employees: Object.values(roster.employees || {}),
  }
}

// ===== 顧問先情報（komon）で「年末調整＝利用」にした会社だけを読む =====
export async function loadNenmatsuClients(): Promise<SharedClient[]> {
  const { db, ref, get } = await dbfns()
  const path = await modulePath(NENMATSU_KEY, '_clients')
  const snap = await get(ref(db, path))
  const val = snap.val() || {}
  return Object.values(val)
    .map((c: any) => ({ id: c.id, name: c.name, code: c.code }))
    .filter((c: SharedClient) => c && c.id && c.name)
    .sort((a, b) => (a.code || '').localeCompare(b.code || '', 'ja', { numeric: true }))
}

// ===== 提出（撮影アップロード）と閲覧 =====

export interface SubmissionRecord {
  empId: string
  name: string
  kana?: string
  submittedAt: string
  docs: Record<string, number> // docKey -> 枚数
  paths: string[] // Storage 上のファイルパス
  declaration?: import('./declaration').Declaration // 本人・配偶者・扶養の申告内容
}

async function storageFns() {
  await getDb() // app初期化＋匿名認証を保証
  const { getApps } = await import('firebase/app')
  const s = await import('firebase/storage')
  const app = getApps()[0]
  return { st: s.getStorage(app), ...s }
}

/** 再提出時のマージ計算（純関数・テスト用にexport）。
 *  今回撮影した書類（docKey）は全ページ置き換え、撮影しなかった書類は前回の画像を残す。
 *  「出し忘れた書類だけ追加で提出する」がいちばん多い再提出パターンのため、
 *  丸ごと上書きにすると前回の画像が記録から外れて一括DLに含まれなくなってしまう。 */
export function mergeSubmissionPaths(
  prevPaths: string[],
  prevDocs: Record<string, number>,
  newPaths: string[],
  newCounts: Record<string, number>,
): { paths: string[]; docs: Record<string, number>; toDelete: string[] } {
  const submitted = new Set(Object.keys(newCounts))
  // パス末尾は `{docKey}_{連番}.jpg`。docKey自体に "_" を含むもの（prev_withholding等）があるため
  // 末尾の `_数字.拡張子` だけを剥がして docKey を得る
  const docKeyOf = (p: string): string => {
    const m = (p.split('/').pop() || '').match(/^(.+)_\d+\.[A-Za-z0-9]+$/)
    return m ? m[1] : ''
  }
  const newSet = new Set(newPaths)
  const kept: string[] = []
  const toDelete: string[] = []
  for (const p of prevPaths) {
    if (newSet.has(p)) continue // 同名で上書きアップロード済み（今回分として数える）
    if (submitted.has(docKeyOf(p))) toDelete.push(p) // 撮り直した書類の余ったページ
    else kept.push(p) // 今回撮影していない書類は前回分を残す
  }
  const docsOut: Record<string, number> = {}
  for (const [k, v] of Object.entries(prevDocs || {})) if (!submitted.has(k)) docsOut[k] = v
  Object.assign(docsOut, newCounts)
  return { paths: [...kept, ...newPaths], docs: docsOut, toDelete }
}

/** 従業員側：撮影済み画像（docKey -> Blob[]）をアップロードし、提出記録を書く（token 配下のみ）。
 *  再提出は書類単位のマージ（mergeSubmissionPaths）。申告内容は今回の入力で更新する。 */
export async function submitDocsPublic(
  token: string,
  emp: NenmatsuEmployee,
  docs: Record<string, Blob[]>,
  declaration?: import('./declaration').Declaration,
): Promise<void> {
  // 前回の提出内容（マージの元）。読み取り失敗のまま進めると、前回の画像を
  // 記録から外した提出を書いてしまう（後述の孤児回収で消えてしまう）ため、ここで止める
  let prev: SubmissionRecord | null = null
  try {
    prev = await getSubmissionPublic(token, emp.id)
  } catch (e) {
    const code = (e as { code?: string; message?: string })?.code || (e as Error)?.message || ''
    throw new Error('前回の提出内容を確認できませんでした。通信環境をご確認のうえ、もう一度お試しください。' + (code ? `（${code}）` : ''))
  }
  const { st, ref: sref, uploadBytes, deleteObject } = await storageFns()
  const paths: string[] = []
  const counts: Record<string, number> = {}
  for (const docKey of Object.keys(docs)) {
    const blobs = docs[docKey]
    if (!blobs || !blobs.length) continue
    counts[docKey] = blobs.length
    for (let i = 0; i < blobs.length; i++) {
      const path = `nenmatsu-public/${token}/${emp.id}/${docKey}_${i + 1}.jpg`
      await uploadBytes(sref(st, path), blobs[i], { contentType: 'image/jpeg' })
      paths.push(path)
    }
  }
  const merged = mergeSubmissionPaths(prev?.paths || [], prev?.docs || {}, paths, counts)
  const { db, ref, set } = await dbfns()
  // 提出日時はサーバー時刻で記録する。スマホの時計が過去にずれていると（例: 日付を手で変えた端末）
  // 事務所側の保存期限清掃（1年6か月）で提出直後に「期限切れ」と判定され消えてしまうため。
  // サーバー時刻が取れないときだけ端末の時計を使う
  // 時刻の取得で送信が止まらないよう、5秒で見切って端末の時計を使う
  const now = (await Promise.race([
    serverNow().catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 5000)),
  ])) ?? Date.now()
  const rec: SubmissionRecord = {
    empId: emp.id,
    name: `${emp.lastName} ${emp.firstName}`.trim(),
    kana: `${emp.kanaLast} ${emp.kanaFirst}`.trim(),
    submittedAt: new Date(now).toISOString(),
    docs: merged.docs,
    paths: merged.paths,
  }
  if (declaration) rec.declaration = declaration
  else if (prev?.declaration) rec.declaration = prev.declaration
  await set(ref(db, publicPath(token, 'submissions', emp.id)), rec)
  // 記録の保存が済んでから、置き換えで不要になった旧ページを削除する
  // （失敗しても記録とは矛盾しない＝参照されない余りが残るだけ。孤児回収が後で拾う）
  for (const p of merged.toDelete) {
    try { await deleteObject(sref(st, p)) } catch { /* ignore */ }
  }
}

/** 従業員側：既に提出済みか確認（二重提出チェック用） */
export async function getSubmissionPublic(
  token: string,
  empId: string,
): Promise<SubmissionRecord | null> {
  const v = (await getRobust(publicPath(token, 'submissions', empId))) as SubmissionRecord | null
  return v ? normalizeSubmission(v) : null
}

/** 事務所側：会社の提出記録一覧（公開領域＋旧・内部パスの両方を統合） */
export async function loadSubmissions(
  yearId: string,
  clientId: string,
): Promise<Record<string, SubmissionRecord>> {
  const { db, ref, get } = await dbfns()
  // 旧形式（rooms/{rk}/nenmatsu/.../submissions）に残っている過去分
  const legacyPath = await modulePath(NENMATSU_KEY, yearId, 'submissions', clientId)
  const legacy = ((await get(ref(db, legacyPath))).val() as Record<string, SubmissionRecord>) || {}
  // 新形式（nenmatsu-public/{token}/submissions）
  let pub: Record<string, SubmissionRecord> = {}
  try {
    const compPath = await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)
    const comp = (await get(ref(db, compPath))).val() as NenmatsuCompany | null
    if (comp && comp.token) {
      pub = ((await get(ref(db, publicPath(comp.token, 'submissions')))).val() as Record<string, SubmissionRecord>) || {}
    }
  } catch { /* ignore */ }
  const all: Record<string, SubmissionRecord> = { ...legacy, ...pub }
  for (const k of Object.keys(all)) all[k] = normalizeSubmission(all[k])
  return all
}

/** RTDB が落とした空配列などを補う（扶養0人の申告内容・paths の無い記録） */
function normalizeSubmission(r: SubmissionRecord): SubmissionRecord {
  if (!r || typeof r !== 'object') return r
  const out: SubmissionRecord = { ...r, docs: r.docs || {}, paths: Array.isArray(r.paths) ? r.paths : r.paths ? Object.values(r.paths as unknown as Record<string, string>) : [] }
  const d = normalizeDeclaration(r.declaration)
  if (d) out.declaration = d
  else delete out.declaration
  return out
}

/**
 * 提出件数だけを数える（一覧表示用）。
 *
 * loadSubmissions は「旧形式 → 会社ノード → 新形式」を**直列に3回**読むので、
 * 100社ぶん回すと往復が300回になり一覧が出るまで数十秒かかっていた。
 * 一覧に必要なのは件数だけなので、呼び出し側が既に持っている token を受け取って
 * 会社ノードの読み直しを省き、残り2つを**同時に**読む（1往復ぶんの待ち時間で済む）。
 *
 * 名簿（CSV）の従業員の提出と、本年入社（名簿に無い・id が n_…）の提出を分けて返す。
 * 本年入社は「従業員 ○名」に含まれないので、まとめて数えると未提出が少なく出てしまう。
 */
export async function countSubmissions(
  yearId: string,
  clientId: string,
  token?: string,
): Promise<{ roster: number; newHires: number }> {
  const { db, ref, get } = await dbfns()
  const legacyPath = await modulePath(NENMATSU_KEY, yearId, 'submissions', clientId)
  const reads: Promise<Record<string, unknown>>[] = [
    get(ref(db, legacyPath)).then((s) => (s.val() as Record<string, unknown>) || {}).catch(() => ({})),
  ]
  if (token) {
    reads.push(
      get(ref(db, publicPath(token, 'submissions')))
        .then((s) => (s.val() as Record<string, unknown>) || {})
        .catch(() => ({})),
    )
  }
  const parts = await Promise.all(reads)
  const ids = new Set<string>()
  for (const p of parts) for (const k of Object.keys(p)) ids.add(k)
  let newHires = 0
  ids.forEach((id) => { if (id.startsWith('n_')) newHires++ })
  return { roster: ids.size - newHires, newHires }
}

/** 保存期間（アップロードから1年6か月）を過ぎた提出データ・画像を自動削除する。
 *  事務所側の画面表示時に呼ばれる */
export const NENMATSU_RETENTION_DAYS = 548 // 約1年6か月
export async function sweepOldSubmissions(
  yearId: string,
  clientId: string,
  maxAgeDays: number = NENMATSU_RETENTION_DAYS,
): Promise<number> {
  // 基準はサーバー時刻。端末の時計が狂っていても期限内の提出を消さない。
  // サーバー時刻が取れないときは削除しない＝安全側に倒す
  const now = await serverNow()
  if (now == null) return 0
  const cutoff = now - maxAgeDays * 24 * 3600 * 1000
  const subs = await loadSubmissions(yearId, clientId)
  const old = Object.values(subs).filter((r) => {
    const t = Date.parse(r.submittedAt || '')
    return t && t < cutoff
  })
  if (!old.length) return 0
  const { st, ref: sref, deleteObject } = await storageFns()
  const { db, ref, get, remove } = await dbfns()
  const compPath = await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)
  const comp = (await get(ref(db, compPath))).val() as NenmatsuCompany | null
  let removed = 0
  for (const rec of old) {
    try {
      for (const p of rec.paths || []) {
        try { await deleteObject(sref(st, p)) } catch { /* 既に無い等は無視 */ }
      }
      if (comp && comp.token) {
        try { await remove(ref(db, publicPath(comp.token, 'submissions', rec.empId))) } catch { /* ignore */ }
      }
      const legacyPath = await modulePath(NENMATSU_KEY, yearId, 'submissions', clientId, rec.empId)
      try { await remove(ref(db, legacyPath)) } catch { /* ignore */ }
      removed++
    } catch { /* 次回に再試行 */ }
  }
  return removed
}

/** 事務所側：1名分の提出を取り消す（テスト提出・誤提出用）。
 *  Storageの画像 → 公開領域の提出記録 → 旧形式の記録の順に削除する。
 *  従業員はその後、同じURLから再提出できる。 */
export async function deleteSubmission(
  yearId: string,
  clientId: string,
  empId: string,
): Promise<void> {
  const { db, ref, get, remove } = await dbfns()
  const subs = await loadSubmissions(yearId, clientId)
  const rec = subs[empId]
  if (rec && (rec.paths || []).length) {
    try {
      const { st, ref: sref, deleteObject } = await storageFns()
      for (const p of rec.paths || []) {
        try { await deleteObject(sref(st, p)) } catch { /* 既に無い等は無視 */ }
      }
    } catch { /* ignore */ }
  }
  try {
    const compPath = await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)
    const comp = (await get(ref(db, compPath))).val() as NenmatsuCompany | null
    if (comp && comp.token) await remove(ref(db, publicPath(comp.token, 'submissions', empId)))
  } catch { /* ignore */ }
  try { await remove(ref(db, await modulePath(NENMATSU_KEY, yearId, 'submissions', clientId, empId))) } catch { /* ignore */ }
}

/** 事務所側：保存パスのファイル群をBlobで取得（ZIP一括DL用） */
export async function getFileBlobs(
  paths: string[],
): Promise<{ name: string; blob: Blob }[]> {
  const { st, ref: sref, getBlob } = await storageFns()
  const out: { name: string; blob: Blob }[] = []
  for (const p of paths) {
    const name = p.split('/').pop() || p
    out.push({ name, blob: await getBlob(sref(st, p)) })
  }
  return out
}

/** 事務所側：ある従業員のアップロードファイルのダウンロードURL一覧（アプリ内閲覧・DL用）。
 *  提出記録の paths を基準にする（ZIP・Drive保存と同じ）。フォルダ列挙を使うと、
 *  再提出で参照が外れた旧画像が現在の提出に混ざって表示されてしまう。
 *  記録に paths が無い旧データに限り、従来どおりフォルダ列挙で代替する。 */
export async function listEmployeeFiles(
  yearId: string,
  clientId: string,
  empId: string,
): Promise<{ name: string; url: string }[]> {
  const { st, ref: sref, listAll, getDownloadURL } = await storageFns()
  const out: { name: string; url: string }[] = []
  try {
    const subs = await loadSubmissions(yearId, clientId)
    const rec = subs[empId]
    if (rec && (rec.paths || []).length) {
      for (const p of rec.paths) {
        try {
          out.push({ name: p.split('/').pop() || p, url: await getDownloadURL(sref(st, p)) })
        } catch { /* 実体が無いパスは飛ばす */ }
      }
      out.sort((a, b) => a.name.localeCompare(b.name))
      if (out.length) return out
    }
  } catch { /* 記録が読めないときはフォルダ列挙で代替 */ }
  const dirs: string[] = []
  try {
    const { db, ref, get } = await dbfns()
    const compPath = await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)
    const comp = (await get(ref(db, compPath))).val() as NenmatsuCompany | null
    if (comp && comp.token) dirs.push(`nenmatsu-public/${comp.token}/${empId}`)
  } catch { /* ignore */ }
  try {
    const rk = await roomKey()
    dirs.push(`nenmatsu/${rk}/${yearId}/${clientId}/${empId}`)
  } catch { /* ignore */ }
  const seen = new Set<string>()
  for (const d of dirs) {
    try {
      const res = await listAll(sref(st, d))
      for (const item of res.items) {
        if (seen.has(item.name)) continue
        seen.add(item.name)
        out.push({ name: item.name, url: await getDownloadURL(item) })
      }
    } catch { /* ignore */ }
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

// ===== 定期清掃（保存期限・孤児画像。全年度・全登録会社が対象） =====

/** どの提出記録からも参照されていない画像（上書き提出で残った旧画像など）を削除する。
 *  アップロード直後で記録が未書き込みのファイルを誤って消さないよう、
 *  作成から7日を超えたものだけを対象にする。 */
const ORPHAN_MIN_AGE_MS = 7 * 24 * 3600 * 1000
export async function cleanupOrphanImages(
  yearId: string,
  clientId: string,
  known?: NenmatsuCompany | null,
): Promise<number> {
  const { db, ref, get } = await dbfns()
  // 呼び出し側が会社ノードを持っていれば読み直さない（全社を回すときの往復を減らす）
  const comp = known !== undefined
    ? known
    : ((await get(ref(db, await modulePath(NENMATSU_KEY, yearId, 'companies', clientId)))).val() as NenmatsuCompany | null)
  if (!comp || !comp.token) return 0
  const subs = await loadSubmissions(yearId, clientId)
  const referenced = new Set<string>()
  for (const r of Object.values(subs)) for (const p of r.paths || []) referenced.add(p)
  // 対象フォルダ＝提出記録のある従業員＋名簿上の従業員
  const empIds = new Set<string>(Object.keys(subs))
  try { (await loadEmployees(yearId, clientId)).forEach((e) => empIds.add(e.id)) } catch { /* ignore */ }
  // 提出も名簿も無い会社は Storage に何も置かれていないので、listAll を投げない
  // （100社×4年で400回の Storage 走査になり、これが清掃のいちばんの重さだった）
  if (!empIds.size) return 0
  const now = await serverNow()
  if (now == null) return 0 // 時刻の基準が無いときは削除しない
  const { st, ref: sref, listAll, deleteObject, getMetadata } = await storageFns()
  let removed = 0
  for (const empId of Array.from(empIds)) {
    let res
    try { res = await listAll(sref(st, `nenmatsu-public/${comp.token}/${empId}`)) } catch { continue }
    for (const item of res.items) {
      if (referenced.has(item.fullPath)) continue
      try {
        const meta = await getMetadata(item)
        const t = Date.parse(meta.timeCreated || '')
        if (!t || now - t < ORPHAN_MIN_AGE_MS) continue
        await deleteObject(item)
        removed++
      } catch { /* 次回に再試行 */ }
    }
  }
  return removed
}

/** 全年度・全登録会社の保存期限超過データと孤児画像を削除する。
 *  【重要】表示中の年度や komon の利用/未利用に関係なく実行する。
 *  以前は表示中年度×利用中の会社しか対象にしておらず、「未利用」に切り替えた会社や
 *  過去年度の提出画像が、保存期限（1年6か月）を過ぎても残り続けていた。
 *  読み取り回数を抑えるため、端末ごとに6時間に1回だけ実行する。 */
export async function sweepAllNenmatsu(): Promise<void> {
  if (typeof window === 'undefined') return
  const KEY = 'nenmatsu-sweep-at'
  try {
    const last = Number(localStorage.getItem(KEY) || 0)
    if (last && Date.now() - last < 6 * 3600 * 1000) return
    // 先に印を付ける（途中で失敗しても6時間後・別端末で再試行される）
    localStorage.setItem(KEY, String(Date.now()))
  } catch { /* localStorage不可でも清掃自体は行う */ }
  const { FY_BY_ID } = await import('./fiscal-year')
  for (const fy of Object.keys(FY_BY_ID)) {
    let comps: Record<string, NenmatsuCompany> = {}
    try { comps = await loadCompanies(fy) } catch { continue }
    const ids = Object.keys(comps)
    // 1社ずつ直列に回すと100社×4年で数分かかる。ブラウザとRTDBを詰まらせない範囲で並列にする
    const CONCURRENCY = 4
    let next = 0
    const worker = async () => {
      for (;;) {
        const i = next++
        if (i >= ids.length) return
        const cid = ids[i]
        try { await sweepOldSubmissions(fy, cid) } catch { /* 次回に再試行 */ }
        try { await cleanupOrphanImages(fy, cid, comps[cid]) } catch { /* 次回に再試行 */ }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker))
  }
}

