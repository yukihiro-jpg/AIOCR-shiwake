'use client'

import { useEffect, useState, useCallback, useRef, Fragment } from 'react'
import GlobalNav from '@/core/ui/GlobalNav'
import { hasRoom, setRoomPassphrase } from '@/core/room'
import { FISCAL_YEARS, defaultFiscalYearId } from '@/lib/nenmatsu/fiscal-year'
import { NENMATSU_DOC_TYPES, DOC_BY_KEY } from '@/lib/nenmatsu/document-types'
import {
  loadNenmatsuClients,
  loadCompanies,
  registerCompany,
  republishRosters,
  processNenmatsuPurgeQueue,
  saveEmployees,
  byCsvOrder,
  loadEmployees,
  loadSubmissions,
  countSubmissions,
  listEmployeeFiles,
  getFileBlobs,
  sweepAllNenmatsu,
  buildUploadUrl,
  loadDefaultDeadline,
  saveDefaultDeadline,
  setCompanyDeadline,
  setCompanyDigest,
  loadRetired,
  setRetired,
  deleteSubmission,
  prevYearId,
  prefillFromCsv,
  hasCsvPrefill,
  type SharedClient,
  type NenmatsuCompany,
  type NenmatsuEmployee,
  type SubmissionRecord,
} from '@/lib/nenmatsu/store'
import { decodeShiftJis, parseJdlCsv, extractPostal, extractDependents, extractSpouse, extractSelfStatus } from '@/lib/nenmatsu/jdl-csv'
import { FY_BY_ID } from '@/lib/nenmatsu/fiscal-year'
import { openGuidePrint, openQrSheetPrint } from '@/lib/nenmatsu/guide'
import { openCheckSheetPrint, openPrintWindowNow, sortEmployeesByCode } from '@/lib/nenmatsu/check-sheet'
import { openConfirmSheetPrint, type ConfirmSheetEmployee } from '@/lib/nenmatsu/confirm-sheet'
import DriveSaveDialog from '@/core/ui/DriveSaveDialog'
import { spouseCategory, dependentCategory, numYen, type Declaration } from '@/lib/nenmatsu/declaration'
import { buildDeclarationExcelBlob, type DeclarationExcelEntry } from '@/lib/nenmatsu/declaration-excel'
import { baselineFromDeclaration, baselineFromCsv, CSV_SELF_PREFILL_SINCE, type Baseline } from '@/lib/nenmatsu/declaration-diff'

interface Row {
  client: SharedClient
  company: NenmatsuCompany
  // 一覧を先に出し、件数は後から埋める（null＝集計中）。
  // roster＝名簿（CSV）の従業員の提出、newHires＝本年入社（名簿に無い人）の提出
  submitted: { roster: number; newHires: number } | null
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

/** 保存パス末尾(life_insurance_1.jpg)を「生命保険料控除証明書_1.jpg」に */
function niceFileName(path: string): string {
  const fn = path.split('/').pop() || path
  const m = fn.match(/^(.*)_(\d+)\.jpg$/i)
  if (m) return `${DOC_BY_KEY[m[1]]?.name || m[1]}_${m[2]}.jpg`
  return fn
}
function safe(name: string): string {
  return (name || '').replace(/[\\/:*?"<>|]/g, '_')
}

/** 期限までの残り日数（期限日の終わりまで）。期限なしは null */
function daysToDeadline(deadline: string): number | null {
  if (!deadline) return null
  const d = new Date(deadline + 'T23:59:59')
  if (isNaN(d.getTime())) return null
  return Math.ceil((d.getTime() - Date.now()) / 86400000)
}

// 提出状況マトリクスの列（提出書類の短縮ラベル。順序は NENMATSU_DOC_TYPES と同じ）
const DOC_COLS: { key: string; label: string }[] = [
  { key: 'life_insurance', label: '生保' },
  { key: 'earthquake_insurance', label: '地震' },
  { key: 'national_pension', label: '国年' },
  { key: 'national_health', label: '国保' },
  { key: 'small_mutual', label: '小規' },
  { key: 'ideco', label: 'iDe' },
  { key: 'housing_loan_declaration', label: '住宅' },
  { key: 'housing_loan_balance', label: '借入' },
  { key: 'prev_withholding', label: '前職' },
]

/** 期限バッジ（残り日数・超過の色分け） */
function DeadlineBadge({ deadline }: { deadline: string }) {
  const days = daysToDeadline(deadline)
  if (days == null) return null
  const [y, m, dd] = deadline.split('-')
  void y
  const label = `${Number(m)}/${Number(dd)}`
  if (days < 0) return <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-bold whitespace-nowrap">期限超過（{label}）</span>
  if (days <= 7) return <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 text-[10px] font-bold whitespace-nowrap">あと{days}日（{label}）</span>
  return <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] whitespace-nowrap">期限 {label}（あと{days}日）</span>
}

export default function NenmatsuContent() {
  const [ready, setReady] = useState(false)
  const [pass, setPass] = useState('')
  const [yearId, setYearId] = useState('R8')
  const [rows, setRows] = useState<Row[]>([])
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [qr, setQr] = useState<{ name: string; url: string; dataUrl: string; deadline: string } | null>(null)
  const [detail, setDetail] = useState<{ company: NenmatsuCompany } | null>(null)
  const [importCheck, setImportCheck] = useState<{ company: NenmatsuCompany } | null>(null)
  const [guide, setGuide] = useState<{ company: NenmatsuCompany } | null>(null)
  /** 確認シートの作成前に、新入社員用の枚数を聞く */
  const [sheetAsk, setSheetAsk] = useState<{ client: SharedClient; company: NenmatsuCompany } | null>(null)
  const [newHireInput, setNewHireInput] = useState('0')
  const [defaultDeadline, setDefaultDeadline] = useState('')
  const [defaultDeadlineInput, setDefaultDeadlineInput] = useState('')
  // 案内PDFの一括作成用に選んだ顧問先ID
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkMsg, setBulkMsg] = useState('')

  useEffect(() => {
    setReady(hasRoom())
    setYearId(defaultFiscalYearId(new Date().getFullYear()))
  }, [])

  // 年度を切り替えたときに、前の年度の集計結果が遅れて入ってこないようにする目印
  const loadSeq = useRef(0)
  // 保守処理（purgeキュー・清掃・名簿移行）を開いてから1回だけ走らせるための目印
  const maintenanceRan = useRef(false)

  const reload = useCallback(async () => {
    if (!hasRoom()) return
    const seq = ++loadSeq.current
    setBusy(true)
    setMsg('')
    try {
      // ---- 1) 一覧を出すのに必要な2件だけを先に読む ----
      // 顧問先200件・利用100社でも、ここは「_clients」と「companies」の1往復ずつで済む。
      const [clients, comps0, dd] = await Promise.all([
        loadNenmatsuClients(),
        loadCompanies(yearId),
        loadDefaultDeadline(yearId).catch(() => ''),
      ])
      let comps = comps0
      setDefaultDeadline(dd)
      setDefaultDeadlineInput(dd)
      // トークン未発行の会社だけ登録する（既存分まで1社ずつ読み直さない）
      const missing = clients.filter((c) => !comps[c.id])
      if (missing.length) {
        await Promise.all(missing.map((c) => registerCompany(yearId, c).catch(() => null)))
        comps = await loadCompanies(yearId)
      }
      if (seq !== loadSeq.current) return
      const base: Row[] = []
      for (const c of clients) {
        const company = comps[c.id]
        if (!company) continue
        base.push({ client: c, company, submitted: null })
      }
      setRows(base)
      setBusy(false)

      // ---- 2) 提出件数は後から並列で埋める ----
      // 1社ずつ待つと100社で300往復になり、一覧が出るまで数十秒かかっていた。
      void (async () => {
        const CONCURRENCY = 10
        const counts: { roster: number; newHires: number }[] = base.map(() => ({ roster: 0, newHires: 0 }))
        let next = 0
        const worker = async () => {
          for (;;) {
            const i = next++
            if (i >= base.length) return
            try {
              counts[i] = await countSubmissions(yearId, base[i].client.id, base[i].company.token)
            } catch { counts[i] = { roster: 0, newHires: 0 } }
            // 10件ごとに画面へ反映（1件ごとに描き直すと重いため）
            if (i % CONCURRENCY === CONCURRENCY - 1 && seq === loadSeq.current) {
              setRows((prev) => prev.map((r, k) => (k <= i ? { ...r, submitted: counts[k] } : r)))
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, base.length) }, worker))
        if (seq === loadSeq.current) setRows((prev) => prev.map((r, k) => ({ ...r, submitted: counts[k] ?? { roster: 0, newHires: 0 } })))
      })()

      // ---- 3) 保守処理は一覧を出したあと裏で走らせる ----
      // 顧問先削除のpurgeキュー処理・保存期限の清掃・旧名簿の移行はどれも重く、
      // 待ってから一覧を出す必要はない（結果は次に開いたときに反映されれば足りる）。
      // どれも全年度が対象なので、年度を切り替えるたびに走らせず、開いてから1回だけにする。
      if (maintenanceRan.current) return
      maintenanceRan.current = true
      void (async () => {
        try { await processNenmatsuPurgeQueue() } catch { /* 次回に再試行 */ }
        try {
          if (typeof window !== 'undefined') {
            for (const fy of Object.keys(FY_BY_ID)) {
              // v3: 前年の申告内容の公開を追加したので、登録済みの全社ぶんを一度だけ配り直す
              // （利用者がCSVを取り込み直さなくても、この画面を開けば従業員ページに前年分が出る）
              // v5: CSVの初期表示に本人の状態・配偶者（別列）・世帯主・甲乙を足したので配り直す
              // v6: 配偶者の前年の合計所得を公開データから外したので配り直す
              const migKey = `nenmatsu-roster-migrated-v6-${fy}`
              if (!localStorage.getItem(migKey)) {
                const ok = await republishRosters(fy)
                if (ok) localStorage.setItem(migKey, '1')
              }
            }
          }
        } catch { /* ignore */ }
        // 保存期限（1年6か月）超過の提出と孤児画像の清掃（端末ごとに6時間に1回）
        try { await sweepAllNenmatsu() } catch { /* 次回に再試行 */ }
      })()
    } catch (e) {
      setMsg('読み込みに失敗しました：' + (e instanceof Error ? e.message : ''))
      setBusy(false)
    }
  }, [yearId])

  useEffect(() => {
    if (ready) reload()
  }, [ready, yearId, reload])

  function saveRoom() {
    if (!pass.trim()) return
    setRoomPassphrase(pass.trim())
    setReady(true)
  }

  async function onCsv(clientId: string, file: File) {
    setBusy(true)
    setMsg('')
    try {
      const buf = await file.arrayBuffer()
      const { employees, skipped } = parseJdlCsv(decodeShiftJis(buf))
      if (!employees.length) {
        setMsg('従業員データを読み取れませんでした。JDLの年末調整CSVか確認してください。')
        setBusy(false)
        return
      }
      await saveEmployees(yearId, clientId, employees)
      await reload()
      setMsg(`従業員 ${employees.length}名を取り込みました（退職等で ${skipped}名を除外）。`)
    } catch (e) {
      setMsg('取込に失敗しました：' + (e instanceof Error ? e.message : ''))
    }
    setBusy(false)
  }

  async function showQr(company: NenmatsuCompany) {
    const url = await buildUploadUrl(yearId, company)
    const QRCode = (await import('qrcode')).default
    const dataUrl = await QRCode.toDataURL(url, { width: 280, margin: 1 })
    setQr({ name: company.name, url, dataUrl, deadline: company.deadline || defaultDeadline || '' })
  }

  function toggleSelect(clientId: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(clientId)) next.delete(clientId)
      else next.add(clientId)
      return next
    })
  }

  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.client.id))
  function toggleSelectAll() {
    setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.client.id)))
  }

  /** 選択した会社の案内PDFを、1社1枚でつないだ1つの印刷ジョブ（＝1つのPDF）にする */
  async function printSelectedGuides() {
    const targets = rows.filter((r) => selected.has(r.client.id))
    if (!targets.length) return
    // ボタンを押した直後（await の前）にウインドウを開く。スマホのSafariはここでしか開けない
    const pw = openPrintWindowNow('案内を作成しています…')
    setBusy(true)
    setBulkMsg(`案内を作成しています…（0 / ${targets.length}社）`)
    try {
      const QRCode = (await import('qrcode')).default
      const yearLabel = FY_BY_ID[yearId]?.label || yearId
      const fyGregorian = FY_BY_ID[yearId]?.gregorian
      const pages = []
      for (let i = 0; i < targets.length; i++) {
        const { client, company } = targets[i]
        const url = await buildUploadUrl(yearId, company)
        pages.push({
          companyName: company.name || client.name,
          yearLabel,
          url,
          qrDataUrl: await QRCode.toDataURL(url, { width: 340, margin: 1 }),
          deadlineText: fmtDeadlineJa(company.deadline || defaultDeadline || ''),
          fyGregorian,
        })
        setBulkMsg(`案内を作成しています…（${i + 1} / ${targets.length}社）`)
      }
      const ok = openGuidePrint(pages, pw)
      setBulkMsg(
        ok
          ? `${targets.length}社ぶんの案内（${targets.length}ページ）を別ウインドウで開きました。印刷ダイアログで「PDFに保存」を選ぶと1つのPDFになります。`
          : 'ポップアップがブロックされました。ブラウザのポップアップを許可してから、もう一度押してください。',
      )
    } catch (e) {
      pw?.close()
      setBulkMsg('案内の作成に失敗しました：' + (e instanceof Error ? e.message : ''))
    }
    setBusy(false)
  }

  /** 選択した会社の提出状況チェック表（経理担当者用）を、会社ごとに改ページした1つの印刷ジョブにする */
  async function printSelectedCheckSheets() {
    const targets = rows.filter((r) => selected.has(r.client.id))
    if (!targets.length) return
    const pw = openPrintWindowNow('チェック表を作成しています…')
    setBusy(true)
    setBulkMsg(`チェック表を作成しています…（0 / ${targets.length}社）`)
    try {
      const yearLabel = FY_BY_ID[yearId]?.label || yearId
      const sheets = []
      for (let i = 0; i < targets.length; i++) {
        const { client, company } = targets[i]
        const retired = await loadRetired(yearId, company.clientId).catch(() => ({} as Record<string, string>))
        const employees = (await loadEmployees(yearId, company.clientId)).filter((e) => !retired[e.id])
        sheets.push({
          companyName: company.name || client.name,
          yearLabel,
          deadlineText: fmtDeadlineJa(company.deadline || defaultDeadline || ''),
          employees,
        })
        setBulkMsg(`チェック表を作成しています…（${i + 1} / ${targets.length}社）`)
      }
      const noRoster = sheets.filter((s) => s.employees.length === 0).map((s) => s.companyName)
      const ok = openCheckSheetPrint(sheets, pw)
      setBulkMsg(
        ok
          ? `${targets.length}社ぶんのチェック表を別ウインドウで開きました。` +
            (noRoster.length ? `（従業員名簿が未取込のため空欄だけの表：${noRoster.join('・')}）` : '')
          : 'ポップアップがブロックされました。ブラウザのポップアップを許可してから、もう一度押してください。',
      )
    } catch (e) {
      pw?.close()
      setBulkMsg('チェック表の作成に失敗しました：' + (e instanceof Error ? e.message : ''))
    }
    setBusy(false)
  }

  /**
   * 紙で配る「年末調整の確認シート」（従業員1人1枚）。今年まだ提出していない方の分だけ作る。
   * 印字する内容は、スマホで従業員が最初に見る内容と同じ順で選ぶ（①前年の提出 ②会社の登録内容＝CSV）。
   * newHires は今年入社した方用の確認シート（白紙）の枚数。既存社員の分のあとに続けて1つの印刷にする。
   */
  async function printConfirmSheets(client: SharedClient, company: NenmatsuCompany, newHires: number) {
    // ポップアップブロック回避のため、ウインドウはクリックの直後（awaitより前）に開く
    const pw = openPrintWindowNow('確認シートを作成しています…')
    try {
      const employees = await loadEmployees(yearId, company.clientId)
      if (!employees.length && !newHires) {
        pw?.close()
        setMsg('従業員名簿が未取込です。「CSV取込」のあとに作成してください（新入社員用だけなら枚数を入れてください）。')
        return
      }
      const now = await loadSubmissions(yearId, company.clientId).catch(() => ({} as Record<string, SubmissionRecord>))
      const retired = await loadRetired(yearId, company.clientId).catch(() => ({} as Record<string, string>))
      const py = prevYearId(yearId)
      let prevSubs: Record<string, SubmissionRecord> = {}
      if (py) { try { prevSubs = await loadSubmissions(py, company.clientId) } catch { /* 前年が無ければCSVの登録内容 */ } }
      const prevLabel = py ? `令和${py.replace(/^R/, '')}年度の提出` : ''
      // 提出済みの人と、退職の印を付けた人は作らない
      const targets = sortEmployeesByCode(employees).filter((e) => !now[e.id] && !retired[e.id])
      const skipped = employees.filter((e) => now[e.id]).length
      if (!targets.length && !newHires) {
        pw?.close()
        setMsg('全員が提出済みのため、確認シートは作成しませんでした。')
        return
      }
      const list: ConfirmSheetEmployee[] = targets.map((e) => {
        const nm = `${e.lastName} ${e.firstName}`.trim()
        const kn = `${e.kanaLast} ${e.kanaFirst}`.trim()
        const pd = prevSubs[e.id]?.declaration
        if (pd) {
          return {
            code: e.code,
            name: `${pd.lastName} ${pd.firstName}`.trim() || nm,
            kana: `${pd.kanaLast} ${pd.kanaFirst}`.trim() || kn,
            birth: pd.birth || e.birth || e.birthRaw,
            postal: pd.postal || '',
            address: pd.address || '',
            householder: pd.householder ? `${pd.householder}（${pd.householderRelation || '本人'}）` : '',
            self: { disability: pd.selfDisability || '非該当', widow: pd.widow || '非該当', student: !!pd.workingStudent },
            taxTable: pd.taxCategory === 'otsu' ? 'otsu' : 'kou',
            spouse: pd.spouse?.exists ? { name: pd.spouse.name, kana: pd.spouse.kana, rel: '配偶者', birth: pd.spouse.birth } : null,
            dependents: (pd.dependents || []).map((d) => ({ name: d.name, kana: d.kana, rel: d.relation, birth: d.birth, together: d.liveTogether ? '同居' : '別居', disability: d.disability })),
            source: prevLabel,
          }
        }
        // 前年の提出が無ければ、CSV（JDL＝前年の扶養控除等申告書）の登録内容を印字する
        const pre = prefillFromCsv(e)
        // 配偶者・扶養親族の前年の収入（所得）は紙には印字しない（今年の見込みを書いてもらう欄だけにする）
        const ps = pre.self
        return {
          code: e.code,
          name: nm,
          kana: kn,
          birth: e.birth || e.birthRaw,
          postal: pre.postal,
          address: pre.address,
          householder: ps?.householder ? `${ps.householder}（${ps.householderRelation || '本人'}）` : '',
          self: ps ? { disability: ps.disability, widow: ps.widow, student: ps.student } : null,
          taxTable: ps?.taxTable === 'otsu' ? 'otsu' : ps?.taxTable === 'kou' ? 'kou' : '',
          spouse: pre.spouse
            ? { name: pre.spouse.name, kana: pre.spouse.kana, rel: '配偶者', birth: pre.spouse.birth, disability: pre.spouse.disability }
            : null,
          dependents: pre.dependents.map((d) => ({ name: d.name, kana: d.kana, rel: d.relation, birth: d.birth, disability: d.disability, note: d.kubun })),
          source: '会社の登録内容',
        }
      })
      const ok = openConfirmSheetPrint({
        companyName: company.name || client.name,
        yearLabel: FY_BY_ID[yearId]?.label || yearId,
        deadlineText: fmtDeadlineJa(company.deadline || defaultDeadline || ''),
        employees: list,
        newHireCount: newHires,
      }, pw)
      setMsg(
        !ok ? 'ポップアップがブロックされました。ブラウザのポップアップを許可してから、もう一度押してください。'
        : `確認シートを別ウインドウで開きました（未提出の${list.length}名分＋新入社員用${newHires}枚）。` + (skipped ? `提出済みの${skipped}名は除いています。` : ''),
      )
    } catch (e) {
      pw?.close()
      setMsg('確認シートの作成に失敗しました：' + (e instanceof Error ? e.message : ''))
    }
  }

  /** 1社ぶんの提出状況チェック表を開く（行の「チェック表」ボタン） */
  async function printCheckSheet(client: SharedClient, company: NenmatsuCompany) {
    const pw = openPrintWindowNow('チェック表を作成しています…')
    try {
      const retired = await loadRetired(yearId, company.clientId).catch(() => ({} as Record<string, string>))
      // 退職の印を付けた人はチェック表に載せない（提出してもらう必要がないため）
      const employees = (await loadEmployees(yearId, company.clientId)).filter((e) => !retired[e.id])
      const ok = openCheckSheetPrint({
        companyName: company.name || client.name,
        yearLabel: FY_BY_ID[yearId]?.label || yearId,
        deadlineText: fmtDeadlineJa(company.deadline || defaultDeadline || ''),
        employees,
      }, pw)
      setMsg(
        !ok ? 'ポップアップがブロックされました。ブラウザのポップアップを許可してから、もう一度押してください。'
        : employees.length === 0 ? '従業員名簿が未取込のため、空欄だけのチェック表を開きました。「CSV取込」のあとに作ると氏名入りになります。'
        : 'チェック表を別ウインドウで開きました。印刷ダイアログで「PDFに保存」を選ぶとPDFになります。',
      )
    } catch (e) {
      pw?.close()
      setMsg('チェック表の作成に失敗しました：' + (e instanceof Error ? e.message : ''))
    }
  }

  async function copyUrl(company: NenmatsuCompany) {
    const url = await buildUploadUrl(yearId, company)
    try {
      await navigator.clipboard.writeText(url)
      setMsg('アップロードURLをコピーしました。')
    } catch {
      window.prompt('URLをコピーしてください', url)
    }
  }

  if (!ready) {
    return (
      <div className="min-h-screen flex flex-col bg-gray-50">
        <GlobalNav currentKey="nenmatsu" />
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="bg-white rounded-2xl border border-gray-200 p-6 w-full max-w-md">
            <h1 className="text-lg font-bold text-gray-800 mb-2">合言葉の設定</h1>
            <p className="text-sm text-gray-500 mb-4">
              データ共有のための合言葉を入力してください（他のアプリと同じ合言葉です）。
            </p>
            <input
              type="password"
              value={pass}
              onChange={(e) => setPass(e.target.value)}
              placeholder="合言葉"
              className="w-full px-3 py-2 border border-gray-300 rounded mb-3"
            />
            <button
              onClick={saveRoom}
              className="w-full py-2 bg-blue-600 text-white rounded font-semibold hover:bg-blue-700"
            >
              設定する
            </button>
          </div>
        </div>
      </div>
    )
  }

  // 1行ぶんの部品。スマホのカード表示とPCの表で同じものを使う
  const rowParts = (r: Row) => {
    const { client, company, submitted } = r
    const eff = company.deadline || defaultDeadline
    // 当年に退職した人（「退職」の印）は未提出に数えない
    const retired = company.retiredCount || 0
    // 未提出＝名簿の人数 − 退職 − 名簿の人の提出。本年入社の提出は名簿の人数に入っていないので引かない
    // （以前はまとめて引いていたため、本年入社が多い会社で未提出が実際より少なく出ていた）
    const remain = submitted == null ? 0 : Math.max(0, (company.employeeCount ?? 0) - retired - submitted.roster)
    const dd = daysToDeadline(eff)
    const check = (
      <input
        type="checkbox"
        checked={selected.has(client.id)}
        onChange={() => toggleSelect(client.id)}
        title="案内PDFの一括作成に含める"
        className="w-4 h-4 accent-emerald-600 align-middle"
      />
    )
    const stats = (
      <>
        従業員 {company.employeeCount ?? 0}名 ／ 提出{' '}
        <span className="font-semibold text-blue-700">{submitted == null ? '…' : submitted.roster}</span>名
        {submitted != null && submitted.newHires > 0 && (
          <span className="ml-1 text-xs text-amber-700" title="名簿（CSV）に無い本年入社の方の提出。従業員数・未提出の計算には含めません">
            ＋本年入社 {submitted.newHires}名
          </span>
        )}
        {remain > 0 && (company.employeeCount ?? 0) > 0 && (
          <span className={`ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold ${dd != null && dd < 0 ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-500'}`}>
            未提出 {remain}名
          </span>
        )}
        {retired > 0 && <span className="ml-1.5 text-[10px] text-gray-400">（退職 {retired}名）</span>}
      </>
    )
    const mail = (
      <label
        className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md border cursor-pointer whitespace-nowrap ${company.digest ? 'border-blue-400 bg-blue-50 text-blue-700' : 'border-gray-200 text-gray-400'}`}
        title="チェックすると、提出状況のまとめメール（11/15〜12/20の毎朝7時ごろ・新しい提出があった日だけ）にこの会社を載せます"
      >
        <input
          type="checkbox"
          checked={!!company.digest}
          onChange={async (e) => {
            const on = e.target.checked
            try {
              await setCompanyDigest(yearId, client.id, on)
              setRows((prev) => prev.map((x) => x.client.id === client.id ? { ...x, company: { ...x.company, digest: on || undefined } } : x))
            } catch { setMsg('メール設定の保存に失敗しました。') }
          }}
          className="w-5 h-5 accent-blue-600"
        />
        <span className="text-xl leading-none" aria-hidden>✉️</span>
      </label>
    )
    const deadlineEditor = (
      <div className="flex items-center gap-1.5 flex-wrap md:flex-nowrap">
        <input
          type="date"
          value={company.deadline || ''}
          placeholder={defaultDeadline}
          title={company.deadline ? 'この会社だけの期限（空にすると既定に戻ります）' : defaultDeadline ? `既定（${defaultDeadline}）を使用中。変更するとこの会社だけ上書きします` : '期限を設定'}
          onChange={async (e) => {
            const v = e.target.value
            try {
              await setCompanyDeadline(yearId, client.id, v)
              setRows((prev) => prev.map((x) => x.client.id === client.id ? { ...x, company: { ...x.company, deadline: v || undefined } } : x))
            } catch { setMsg('期限の保存に失敗しました。') }
          }}
          className={`px-2 py-1 text-xs border rounded ${company.deadline ? 'border-blue-400 text-blue-800' : 'border-gray-200 text-gray-500'}`}
        />
        <DeadlineBadge deadline={eff} />
      </div>
    )
    const actions = (
      <>
        <label className="px-2.5 py-1.5 text-xs border border-gray-300 rounded hover:bg-gray-50 cursor-pointer whitespace-nowrap">
          CSV取込
          <input
            type="file"
            accept=".csv,.txt"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) onCsv(client.id, f)
              e.target.value = ''
            }}
          />
        </label>
        <button onClick={() => copyUrl(company)} className="px-2.5 py-1.5 text-xs border border-gray-300 rounded hover:bg-gray-50 whitespace-nowrap">URLコピー</button>
        <button onClick={() => showQr(company)} className="px-2.5 py-1.5 text-xs border border-gray-300 rounded hover:bg-gray-50 whitespace-nowrap">QR表示</button>
        <button onClick={() => setGuide({ company })} className="px-2.5 py-1.5 text-xs border border-emerald-300 text-emerald-700 rounded hover:bg-emerald-50 whitespace-nowrap">案内PDF</button>
        <button onClick={() => printCheckSheet(client, company)} title="経理担当者用の提出状況チェック表（取込済み従業員＋手書き追加欄）" className="px-2.5 py-1.5 text-xs border border-emerald-300 text-emerald-700 rounded hover:bg-emerald-50 whitespace-nowrap">チェック表</button>
        <button onClick={() => { setSheetAsk({ client, company }); setNewHireInput('0') }} title="紙で配る確認シート（未提出の従業員1人1枚。登録内容を印字し、変更を書き込んでもらう）" className="px-2.5 py-1.5 text-xs border border-emerald-300 text-emerald-700 rounded hover:bg-emerald-50 whitespace-nowrap">確認シート</button>
        <button onClick={() => setImportCheck({ company })} className="px-2.5 py-1.5 text-xs border border-gray-300 rounded hover:bg-gray-50 whitespace-nowrap">取込内容確認</button>
        <button onClick={() => setDetail({ company })} className="px-2.5 py-1.5 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 whitespace-nowrap">提出状況・閲覧</button>
      </>
    )
    return { check, stats, mail, deadlineEditor, actions }
  }

  return (
    <div className="min-h-screen flex flex-col bg-gray-50">
      <GlobalNav currentKey="nenmatsu" />
      <div className="flex-1 p-3 md:p-6 max-w-[1900px] w-full mx-auto">
        <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
          <h1 className="text-base md:text-xl font-bold text-gray-800">年調データ受信 — 控除証明書・申告データの回収</h1>
          <div className="flex items-center gap-2">
            <label className="text-sm text-gray-500">年度</label>
            <select
              value={yearId}
              onChange={(e) => setYearId(e.target.value)}
              className="px-3 py-1.5 text-sm border border-gray-300 rounded"
            >
              {FISCAL_YEARS.map((y) => (
                <option key={y.id} value={y.id}>
                  {y.label}
                </option>
              ))}
            </select>
            <button
              onClick={reload}
              disabled={busy}
              className="px-3 py-1.5 text-sm border border-gray-300 rounded hover:bg-gray-50 disabled:opacity-50"
            >
              更新
            </button>
          </div>
        </div>

        {msg && (
          <div className="mb-4 text-sm bg-blue-50 border border-blue-200 text-blue-800 rounded px-3 py-2">
            {msg}
          </div>
        )}

        {/* 提出期限（年度の既定。会社別は一覧の各行で上書き） */}
        <div className="bg-white rounded-2xl border border-gray-200 px-4 py-3 mb-4 flex items-center gap-3 flex-wrap">
          <span className="text-sm font-semibold text-gray-700">📅 提出期限（全社の既定）</span>
          <input
            type="date"
            value={defaultDeadlineInput}
            onChange={(e) => setDefaultDeadlineInput(e.target.value)}
            className="px-3 py-1.5 text-sm border border-gray-300 rounded"
          />
          <button
            onClick={async () => {
              setBusy(true)
              try {
                await saveDefaultDeadline(yearId, defaultDeadlineInput)
                setDefaultDeadline(defaultDeadlineInput)
                setMsg(defaultDeadlineInput ? '既定の提出期限を保存し、従業員向けページに反映しました。' : '既定の提出期限を解除しました。')
              } catch (e) {
                setMsg('保存に失敗しました：' + (e instanceof Error ? e.message : ''))
              }
              setBusy(false)
            }}
            disabled={busy || defaultDeadlineInput === defaultDeadline}
            className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-40"
          >
            保存して全社に適用
          </button>
          <span className="text-[11px] text-gray-400">
            従業員向けページに期限と残り日数が表示されます（期限後も提出は受け付け、警告を表示）。会社ごとに変えたい場合は下の一覧の期限欄で上書きできます。
          </span>
        </div>

        <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100 text-sm text-gray-500">
            「顧問先情報登録」の「アプリ利用」で<strong>年調データ受信＝利用</strong>にした会社が表示されます。JDLのCSVで従業員を取り込み、URL/QRを配布してください。
          </div>
          {rows.length === 0 ? (
            <div className="p-6 text-center text-sm text-gray-500">
              対象会社がありません。「顧問先情報登録」の「アプリ利用」で対象会社の<strong>年調データ受信</strong>を<strong>利用</strong>に設定してください。
            </div>
          ) : (
            <>
            {/* 案内PDFの一括作成バー（選択が0件でも操作方法が分かるよう常に出す） */}
            <div className="px-4 py-2.5 border-b border-gray-100 bg-emerald-50/50 flex items-center gap-3 flex-wrap">
              <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                <input type="checkbox" checked={allSelected} onChange={toggleSelectAll} className="w-4 h-4 accent-emerald-600" />
                全件選択
              </label>
              <span className="text-sm text-gray-500">
                選択 <span className="font-bold text-emerald-700">{selected.size}</span> 社
              </span>
              <button
                onClick={printSelectedGuides}
                disabled={busy || selected.size === 0}
                className="px-3 py-1.5 text-xs bg-emerald-600 text-white rounded font-semibold hover:bg-emerald-700 disabled:opacity-40"
              >
                📄 選択した会社の案内PDFをまとめて作成（1社1枚）
              </button>
              <button
                onClick={printSelectedCheckSheets}
                disabled={busy || selected.size === 0}
                title="顧問先の経理担当者が提出状況を手書きで管理するための表（取込済みの従業員名簿＋手書き追加欄）"
                className="px-3 py-1.5 text-xs border border-emerald-600 text-emerald-800 bg-white rounded font-semibold hover:bg-emerald-50 disabled:opacity-40"
              >
                ✅ 提出状況チェック表をまとめて作成（経理担当者用）
              </button>
              {selected.size > 0 && (
                <button onClick={() => setSelected(new Set())} className="px-3 py-1.5 text-xs border border-gray-300 rounded hover:bg-white">
                  選択解除
                </button>
              )}
              <span className="text-[11px] text-gray-400">
                印刷ダイアログの送信先で「PDFに保存」を選ぶと、選んだ会社ぶんが1つのPDFファイルになります。
              </span>
            </div>
            {bulkMsg && (
              <div className="px-4 py-2 text-xs bg-emerald-50 border-b border-emerald-100 text-emerald-800">{bulkMsg}</div>
            )}
            {/* スマホ：6列の表は操作ボタンが縦に積まれて行が異常に高くなるのでカード表示にする */}
            <ul className="md:hidden divide-y divide-gray-100">
              {rows.map((r) => {
                const p = rowParts(r)
                return (
                  <li key={r.client.id} className={`p-3 flex gap-2.5 ${selected.has(r.client.id) ? 'bg-emerald-50/40' : ''}`}>
                    <span className="pt-0.5 shrink-0">{p.check}</span>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-semibold text-gray-800 break-words">
                        <span className="text-gray-400 font-normal mr-1.5">{r.client.code || '—'}</span>
                        {r.client.name}
                      </div>
                      <div className="text-xs text-gray-600 mt-1">{p.stats}<span className="ml-2">{p.mail}</span></div>
                      <div className="mt-1.5">{p.deadlineEditor}</div>
                      <div className="flex flex-wrap gap-1.5 mt-2">{p.actions}</div>
                    </div>
                  </li>
                )
              })}
            </ul>

            <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 text-gray-500">
                  <th className="px-3 py-2 w-10">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleSelectAll}
                      title="全件選択 / 解除"
                      className="w-4 h-4 accent-emerald-600 align-middle"
                    />
                  </th>
                  <th className="text-left px-3 py-2 font-semibold whitespace-nowrap">コード</th>
                  <th className="text-left px-3 py-2 font-semibold">会社名</th>
                  <th className="text-left px-3 py-2 font-semibold whitespace-nowrap">従業員 / 提出</th>
                  <th className="text-left px-3 py-2 font-semibold">提出期限</th>
                  <th className="px-2 py-2 font-semibold whitespace-nowrap" title="チェックした会社を、提出状況のまとめメール（毎朝7時ごろ・11/15〜12/20）に載せます">✉️ メール</th>
                  <th className="text-right px-3 py-2 font-semibold">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const p = rowParts(r)
                  return (
                  <tr key={r.client.id} className={`border-t border-gray-100 ${selected.has(r.client.id) ? 'bg-emerald-50/40' : ''}`}>
                    <td className="px-3 py-3">{p.check}</td>
                    <td className="px-3 py-2.5 text-gray-700 whitespace-nowrap">{r.client.code || '—'}</td>
                    <td className="px-3 py-2.5 font-medium text-gray-800 whitespace-nowrap">{r.client.name}</td>
                    <td className="px-3 py-2.5 text-gray-600 whitespace-nowrap">{p.stats}</td>
                    <td className="px-3 py-2.5">{p.deadlineEditor}</td>
                    <td className="px-2 py-2.5 text-center">{p.mail}</td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-1.5 justify-end flex-nowrap">{p.actions}</div>
                    </td>
                  </tr>
                )})}
              </tbody>
            </table>
            </div>
            </>
          )}
        </div>

        <p className="text-xs text-gray-400 mt-4">
          ※ 写真アップロードには Firebase Storage（Blazeプラン）の有効化とセキュリティルール設定が必要です。マイナンバーの暗号収集・前年差分は順次追加します。
        </p>
      </div>

      {qr && (
        <Overlay onClose={() => setQr(null)}>
          <h2 className="font-bold text-gray-800 mb-1">{qr.name}</h2>
          <p className="text-xs text-gray-500 mb-3">従業員に配布するQRコード</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={qr.dataUrl} alt="QR" className="mx-auto mb-3" />
          <div className="text-[11px] text-gray-500 break-all bg-gray-50 rounded p-2 mb-3">{qr.url}</div>
          <button
            onClick={async () => {
              // 掲示用に大きいQRを作り直してから印刷する（画面表示用の280pxのまま刷ると粗くなる）
              const pw = openPrintWindowNow('QRコードを作成しています…')
              const QRCode = (await import('qrcode')).default
              const big = await QRCode.toDataURL(qr.url, { width: 1024, margin: 1 })
              const ok = openQrSheetPrint({
                companyName: qr.name,
                yearLabel: FY_BY_ID[yearId]?.label || yearId,
                url: qr.url,
                qrDataUrl: big,
                deadlineText: fmtDeadlineJa(qr.deadline),
                fyGregorian: FY_BY_ID[yearId]?.gregorian,
              }, pw)
              if (!ok) setMsg('ポップアップがブロックされました。ブラウザのポップアップを許可してから、もう一度押してください。')
            }}
            className="w-full py-2.5 bg-blue-600 text-white rounded-lg font-semibold hover:bg-blue-700"
          >
            🖨 このQRコードを印刷（A4横・2枚分）
          </button>
          <p className="text-[11px] text-gray-400 mt-2">
            A4横1枚に同じものを左右2面ならべて印刷します。<b>真ん中の切り取り線で半分に切ると2枚分</b>になるので、
            1枚を掲示・1枚を保管、といった使い方ができます（紛失時の予備にもなります）。1人1枚お配りする場合は「案内PDF」をお使いください。
          </p>
        </Overlay>
      )}

      {detail && (
        <CompanyDetail
          yearId={yearId}
          company={detail.company}
          defaultDeadline={defaultDeadline}
          onRetiredChange={(cid, n) => setRows((prev) => prev.map((x) => x.client.id === cid ? { ...x, company: { ...x.company, retiredCount: n || undefined } } : x))}
          onClose={() => setDetail(null)}
        />
      )}

      {importCheck && (
        <ImportCheck
          yearId={yearId}
          company={importCheck.company}
          onClose={() => setImportCheck(null)}
        />
      )}

      {sheetAsk && (() => {
        const n = Number(newHireInput.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)))
        const valid = Number.isInteger(n) && n >= 0 && n <= 100
        const go = () => {
          if (!valid) return
          const a = sheetAsk
          setSheetAsk(null)
          void printConfirmSheets(a.client, a.company, n)
        }
        return (
          <Overlay onClose={() => setSheetAsk(null)}>
            <h2 className="font-bold text-gray-800 mb-1">確認シートの作成（{sheetAsk.company.name || sheetAsk.client.name}）</h2>
            <p className="text-xs text-gray-500 mb-4">
              未提出の従業員は1人1枚、登録内容を印字した確認シートを作ります。
              今年入社した方用の確認シート（白紙・記入式）も、ここで入れた枚数だけ続けて作ります。
            </p>
            <label className="block text-sm text-gray-700 mb-1">新入社員用は何枚印刷しますか？</label>
            <div className="flex items-center gap-2">
              <input
                autoFocus
                inputMode="numeric"
                value={newHireInput}
                onChange={(e) => setNewHireInput(e.target.value)}
                onFocus={(e) => e.target.select()}
                onKeyDown={(e) => { if (e.key === 'Enter') go() }}
                className="w-24 border border-gray-300 rounded px-2 py-1.5 text-right"
              />
              <span className="text-sm text-gray-600">枚</span>
              <button
                onClick={go}
                disabled={!valid}
                className="ml-2 px-4 py-1.5 bg-emerald-600 text-white rounded text-sm disabled:opacity-40"
              >作成する</button>
            </div>
            {!valid && <p className="text-xs text-red-600 mt-1">0〜100の数字で入れてください。</p>}
            <p className="text-[11px] text-gray-400 mt-2">いない場合は 0 のまま「作成する」を押してください。</p>
          </Overlay>
        )
      })()}

      {guide && (
        <GuideModal
          yearId={yearId}
          company={guide.company}
          defaultDeadline={defaultDeadline}
          onClose={() => setGuide(null)}
        />
      )}
    </div>
  )
}

/** ISO日付（YYYY-MM-DD）を「2026年11月30日（月）」の形にする。空なら空文字 */
function fmtDeadlineJa(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso + 'T00:00:00')
  if (isNaN(d.getTime())) return iso
  const w = ['日', '月', '火', '水', '木', '金', '土'][d.getDay()]
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${w}）`
}

/** 従業員向け「年末調整のご案内」PDF（印刷）を作成するモーダル。
 *  QR・URLを用意し、提出期限を設定して A4 の案内を印刷（PDF保存）できる。 */
function GuideModal({
  yearId,
  company,
  defaultDeadline,
  onClose,
}: {
  yearId: string
  company: NenmatsuCompany
  defaultDeadline: string
  onClose: () => void
}) {
  const fy = FY_BY_ID[yearId]
  const gregorian = fy?.gregorian || new Date().getFullYear()
  // 会社別期限 ＞ 年度既定 ＞ 年度テンプレの順で初期値にする（案内PDFとアプリ表示の期限を一致させる）
  const initialDeadline = company.deadline || defaultDeadline || `${gregorian}-${fy?.deadlineMMDD || '11-30'}`
  const [deadline, setDeadline] = useState(initialDeadline)
  const [url, setUrl] = useState('')
  const [qr, setQr] = useState('')
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  useEffect(() => {
    ;(async () => {
      setLoading(true)
      setErr('')
      try {
        const u = await buildUploadUrl(yearId, company)
        const QRCode = (await import('qrcode')).default
        const dataUrl = await QRCode.toDataURL(u, { width: 340, margin: 1 })
        setUrl(u)
        setQr(dataUrl)
      } catch (e) {
        setErr('QRの生成に失敗しました：' + (e instanceof Error ? e.message : ''))
      } finally {
        setLoading(false)
      }
    })()
  }, [yearId, company])

  const fmtDeadline = fmtDeadlineJa
  const [sheetBusy, setSheetBusy] = useState(false)
  const [sheetMsg, setSheetMsg] = useState('')

  /** 経理担当者用の提出状況チェック表（取込済みの従業員名簿＋手書き追加欄） */
  async function makeCheckSheet() {
    const pw = openPrintWindowNow('チェック表を作成しています…')
    setSheetBusy(true)
    setSheetMsg('')
    try {
      const retired = await loadRetired(yearId, company.clientId).catch(() => ({} as Record<string, string>))
      // 退職の印を付けた人はチェック表に載せない（提出してもらう必要がないため）
      const employees = (await loadEmployees(yearId, company.clientId)).filter((e) => !retired[e.id])
      const ok = openCheckSheetPrint({
        companyName: company.name,
        yearLabel: fy?.label || `${gregorian}年`,
        deadlineText: fmtDeadline(deadline),
        employees,
      }, pw)
      if (!ok) {
        setSheetMsg('ポップアップがブロックされました。ブラウザのポップアップを許可してから、もう一度押してください。')
      } else if (employees.length === 0) {
        setSheetMsg('従業員名簿が未取込のため、空欄だけの表を開きました。「CSV取込」のあとに作ると氏名入りになります。')
      }
    } catch (e) {
      pw?.close()
      setSheetMsg('チェック表の作成に失敗しました：' + (e instanceof Error ? e.message : ''))
    } finally {
      setSheetBusy(false)
    }
  }

  function make() {
    if (!qr || !url) return
    const ok = openGuidePrint({
      companyName: company.name,
      yearLabel: fy?.label || `${gregorian}年`,
      url,
      qrDataUrl: qr,
      deadlineText: fmtDeadline(deadline),
      fyGregorian: gregorian,
    })
    if (!ok) {
      alert('ポップアップがブロックされました。ブラウザのポップアップを許可してから、もう一度「案内PDFを作成」を押してください。')
      return
    }
    // 案内に印字した期限をこの会社の提出期限として保存（従業員向けページの表示と一致させる）
    if (deadline && deadline !== (company.deadline || defaultDeadline)) {
      setCompanyDeadline(yearId, company.clientId, deadline).catch(() => { /* 表示は次回更新時に反映 */ })
    }
  }

  return (
    <Overlay onClose={onClose}>
      <h2 className="font-bold text-gray-800 mb-1">{company.name} — 年末調整のご案内（従業員配布用）</h2>
      <p className="text-xs text-gray-500 mb-4">
        QRコード・使い方・提出期限を1枚にまとめたA4の案内を作成します。ボタンを押すと印刷画面が開くので、
        送信先を「<b>PDFに保存</b>」にすればPDFとしてダウンロードできます（印刷して配布も可）。
      </p>

      {err && (
        <div className="text-sm bg-red-50 border border-red-200 text-red-700 rounded px-3 py-2 mb-3">{err}</div>
      )}

      <div className="flex gap-4 items-start mb-4 flex-wrap">
        <div className="border border-gray-200 rounded-lg p-3 bg-gray-50 text-center">
          {loading ? (
            <div className="w-[160px] h-[160px] flex items-center justify-center text-xs text-gray-400">生成中...</div>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={qr} alt="QR" className="w-[160px] h-[160px]" />
          )}
          <div className="text-[10px] text-gray-500 break-all mt-2 max-w-[160px]">{url}</div>
        </div>
        <div className="flex-1 min-w-[220px]">
          <label className="block text-sm font-medium text-gray-700 mb-1">提出期限</label>
          <input
            type="date"
            value={deadline}
            onChange={(e) => setDeadline(e.target.value)}
            className="px-3 py-2 border border-gray-300 rounded text-sm mb-2"
          />
          <p className="text-xs text-gray-500 mb-3">
            案内には「{fmtDeadline(deadline)}」と、<b className="text-red-600">期限を過ぎると会社で年末調整ができない</b>旨を明記します。
          </p>
          <button
            onClick={make}
            disabled={loading || !qr}
            className="px-4 py-2 text-sm bg-emerald-600 text-white rounded font-semibold hover:bg-emerald-700 disabled:opacity-50"
          >
            📄 案内PDFを作成（印刷 / PDF保存）
          </button>
        </div>
      </div>

      <div className="border-t border-gray-200 pt-3 mb-3">
        <div className="text-sm font-medium text-gray-700 mb-1">経理ご担当者用：提出状況チェック表</div>
        <p className="text-xs text-gray-500 mb-2">
          取り込んだ従業員名簿を社員コード順に並べ、スマホ提出・マイナンバー受領・前職源泉徴収票などを
          手書きでチェックできるA4の表です。名簿に無い方（本年入社など）を書き足す空欄も付きます。案内PDFと一緒にお渡しください。
        </p>
        <button
          onClick={makeCheckSheet}
          disabled={sheetBusy}
          className="px-4 py-2 text-sm border border-emerald-600 text-emerald-800 bg-white rounded font-semibold hover:bg-emerald-50 disabled:opacity-50"
        >
          {sheetBusy ? '作成中…' : '✅ チェック表を作成（印刷 / PDF保存）'}
        </button>
        {sheetMsg && <p className="mt-2 text-xs text-amber-700">{sheetMsg}</p>}
      </div>

      <p className="text-[11px] text-gray-400">
        ※ 文字は Noto Sans JP で表示されます。従業員は iPhone / Android / PC の Chrome・Safari で利用できます。
      </p>
    </Overlay>
  )
}

function ImportCheck({
  yearId,
  company,
  onClose,
}: {
  yearId: string
  company: NenmatsuCompany
  onClose: () => void
}) {
  const [employees, setEmployees] = useState<NenmatsuEmployee[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [openId, setOpenId] = useState('')

  useEffect(() => {
    ;(async () => {
      setLoading(true)
      setErr('')
      try {
        const emp = await loadEmployees(yearId, company.clientId)
        emp.sort((a, b) => (a.kanaLast + a.kanaFirst).localeCompare(b.kanaLast + b.kanaFirst, 'ja'))
        setEmployees(emp)
      } catch (e) {
        setErr('読み込みに失敗しました：' + (e instanceof Error ? e.message : ''))
      } finally {
        setLoading(false)
      }
    })()
  }, [yearId, company.clientId])

  return (
    <Overlay onClose={onClose}>
      <h2 className="font-bold text-gray-800 mb-1">{company.name} — CSV取込内容の確認</h2>
      <p className="text-xs text-gray-500 mb-3">
        取り込んだ従業員 {employees.length}名。氏名をクリックすると、CSVの各列の内容（扶養親族情報を含む）を確認できます。
      </p>
      {err && (
        <div className="text-sm bg-red-50 border border-red-200 text-red-700 rounded px-3 py-2 mb-3">
          {err}
        </div>
      )}
      {loading ? (
        <p className="text-sm text-gray-500 py-6 text-center">読み込み中...</p>
      ) : employees.length === 0 ? (
        <p className="text-sm text-gray-500 py-6 text-center">
          従業員が未取込です。CSVを取り込んでください。
        </p>
      ) : (
        <div className="overflow-x-auto">
        <table className="w-full text-sm min-w-[700px] md:min-w-0">
          <thead>
            <tr className="bg-gray-50 text-gray-500">
              <th className="text-left px-3 py-2">氏名</th>
              <th className="text-left px-3 py-2">生年月日</th>
              <th className="text-left px-3 py-2">郵便番号</th>
              <th className="text-left px-3 py-2">住所</th>
              <th className="text-left px-3 py-2">配偶者・扶養親族</th>
            </tr>
          </thead>
          <tbody>
            {employees.map((e) => {
              const postal = extractPostal(e.rawCells)
              const deps = extractDependents(e.rawCells)
              const sp = extractSpouse(e.rawCells)
              const st = extractSelfStatus(e.rawCells)
              const stText = st
                ? [
                    st.taxTable === 'otsu' ? '乙欄' : '',
                    st.disability !== '非該当' ? st.disability : '',
                    st.widow !== '非該当' ? st.widow : '',
                    st.student ? '勤労学生' : '',
                  ].filter(Boolean).join('・')
                : ''
              return (
                <Fragment key={e.id}>
                  <tr
                    className="border-t border-gray-100 cursor-pointer hover:bg-blue-50/40"
                    onClick={() => setOpenId(openId === e.id ? '' : e.id)}
                  >
                    <td className="px-3 py-2 text-gray-800">
                      {e.lastName} {e.firstName}
                      <div className="text-[11px] text-gray-400">
                        {e.kanaLast} {e.kanaFirst}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-gray-600">
                      {e.birth || e.birthRaw || '—'}
                      {!e.birth && (
                        <span className="ml-1 px-1.5 py-0.5 rounded bg-red-100 text-red-600 text-[10px] font-bold whitespace-nowrap"
                          title="生年月日を読み取れないため、この従業員は公開ページで本人確認できず提出がブロックされます。CSVの生年月日をご確認ください。">⚠ 本人確認不可</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-gray-600">{postal || '—'}</td>
                    <td className="px-3 py-2 text-gray-600">{e.address || '—'}</td>
                    <td className="px-3 py-2 text-gray-600">
                      {[sp ? '配偶者' : '', deps.length ? `扶養${deps.length}名` : ''].filter(Boolean).join('・') || 'なし'}
                      {stText && <div className="text-[11px] text-amber-700">{stText}</div>}
                    </td>
                  </tr>
                  {openId === e.id && (
                    <tr className="bg-gray-50">
                      <td colSpan={5} className="px-3 py-2">
                        {st && (
                          <div className="text-[12px] text-gray-600 mb-1">
                            本人の状態：障害者 {st.disability}／寡婦・ひとり親 {st.widow}／勤労学生 {st.student ? '該当' : '非該当'}
                            {st.householder && <>　世帯主：{st.householder}（{st.householderRelation || '本人'}）</>}
                            {st.taxTable && <>　{st.taxTable === 'otsu' ? '乙欄' : '甲欄'}</>}
                          </div>
                        )}
                        {sp && (
                          <div className="text-[12px] text-gray-600 mb-1">
                            配偶者：{sp.name}{sp.kana && `（${sp.kana}）`}　{sp.birth || sp.birthRaw}
                            {sp.disability !== '非該当' && `　${sp.disability}`}
                            {sp.deduction && `　${sp.deduction}`}
                          </div>
                        )}
                        {deps.length === 0 ? (
                          <div className="text-[12px] text-gray-500">扶養親族なし</div>
                        ) : (
                          <table className="w-full text-[12px] mb-2">
                            <thead>
                              <tr className="text-gray-400">
                                <th className="text-left py-1">続柄</th>
                                <th className="text-left py-1">氏名</th>
                                <th className="text-left py-1">生年月日</th>
                                <th className="text-left py-1">区分</th>
                              </tr>
                            </thead>
                            <tbody>
                              {deps.map((dep, i) => (
                                <tr key={i} className="border-t border-gray-200">
                                  <td className="py-1 text-gray-700">{dep.relation || '—'}</td>
                                  <td className="py-1 text-gray-800">{dep.name || '—'}</td>
                                  <td className="py-1 text-gray-700">{dep.birth || dep.birthRaw || '—'}</td>
                                  <td className="py-1 text-gray-700">{[dep.kubun, dep.disability !== '非該当' ? dep.disability : ''].filter(Boolean).join('・') || '—'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                        <details>
                          <summary className="text-[11px] text-gray-400 cursor-pointer">
                            CSVの全列（列番号: 内容）を表示
                          </summary>
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-0.5 max-h-64 overflow-auto mt-1">
                            {(e.rawCells || []).map((v, i) =>
                              v ? (
                                <div key={i} className="text-[11px] flex gap-1">
                                  <span className="text-gray-400 shrink-0">{i}:</span>
                                  <span className="text-gray-700 break-all">{v}</span>
                                </div>
                              ) : null,
                            )}
                          </div>
                        </details>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
        </div>
      )}
      <p className="text-[11px] text-gray-400 mt-3">
        ※ 扶養親族の郵便番号・住所はJDLのCSVに含まれないため、続柄・氏名・生年月日のみ表示します。
      </p>
    </Overlay>
  )
}

function Overlay({ children, onClose, wide }: { children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div
      className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget) (onClose)() }}
    >
      <div
        className={`bg-white rounded-2xl p-6 ${wide ? 'max-w-6xl' : 'max-w-2xl'} w-full max-h-[85vh] overflow-auto`}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
        <div className="text-right mt-4">
          <button onClick={onClose} className="px-4 py-2 bg-gray-200 text-gray-700 rounded text-sm">
            閉じる
          </button>
        </div>
      </div>
    </div>
  )
}

function CompanyDetail({
  yearId,
  company,
  defaultDeadline,
  onRetiredChange,
  onClose,
}: {
  yearId: string
  company: NenmatsuCompany
  defaultDeadline: string
  onRetiredChange?: (clientId: string, count: number) => void
  onClose: () => void
}) {
  const [employees, setEmployees] = useState<NenmatsuEmployee[]>([])
  const [retired, setRetiredMap] = useState<Record<string, string>>({})
  async function toggleRetired(e: NenmatsuEmployee, on: boolean) {
    if (on && !confirm(`${e.lastName} ${e.firstName} さんを「退職」にしますか？\n\n未提出の数・未提出者のコピー・確認シート・チェック表・まとめメールから外れます（あとで外すこともできます）。`)) return
    try {
      const n = await setRetired(yearId, company.clientId, e.id, on)
      setRetiredMap((prev) => { const x = { ...prev }; if (on) x[e.id] = new Date().toISOString(); else delete x[e.id]; return x })
      onRetiredChange?.(company.clientId, n)
    } catch (err) {
      alert('保存に失敗しました：' + (err instanceof Error ? err.message : ''))
    }
  }
  const [subs, setSubs] = useState<Record<string, SubmissionRecord>>({})
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  // 開いた従業員の行のすぐ下に出す（empId で行を特定する）
  const [files, setFiles] = useState<{ empId: string; emp: string; items: { name: string; url: string }[] } | null>(
    null,
  )
  const [declView, setDeclView] = useState<{ empId: string; name: string; decl: Declaration } | null>(null)
  /** 提出取消の確認ダイアログ（「取消」と入力したときだけ実行できる） */
  const [cancelAsk, setCancelAsk] = useState<NenmatsuEmployee | null>(null)
  const [cancelInput, setCancelInput] = useState('')
  const fyGregorian = FY_BY_ID[yearId]?.gregorian || new Date().getFullYear()

  useEffect(() => {
    ;(async () => {
      setLoading(true)
      setErr('')
      try {
        const [emp, sub, ret] = await Promise.all([
          loadEmployees(yearId, company.clientId),
          loadSubmissions(yearId, company.clientId),
          loadRetired(yearId, company.clientId).catch(() => ({} as Record<string, string>)),
        ])
        emp.sort((a, b) => (a.kanaLast + a.kanaFirst).localeCompare(b.kanaLast + b.kanaFirst, 'ja'))
        setEmployees(emp)
        setSubs(sub)
        setRetiredMap(ret)
      } catch (e) {
        setErr('読み込みに失敗しました：' + (e instanceof Error ? e.message : ''))
      } finally {
        setLoading(false)
      }
    })()
  }, [yearId, company.clientId])

  const [zipMsg, setZipMsg] = useState('')
  const [driveOpen, setDriveOpen] = useState(false)

  // 本年入社（新規）提出者：CSV名簿に存在しない empId（n_…）の提出を一覧・DLに含める。
  // これをしないと新入社員の提出が事務所側から一切見えないまま保存期限で消えてしまう。
  const knownIds = new Set(employees.map((e) => e.id))
  const newHires: NenmatsuEmployee[] = Object.entries(subs)
    .filter(([id]) => !knownIds.has(id))
    .map(([id, rec]) => ({
      id, code: '',
      lastName: rec.name || '(氏名不明)', firstName: '',
      kanaLast: rec.kana || '', kanaFirst: '',
      birth: '', birthRaw: '', isNewHire: true,
    }))
  const displayEmployees: NenmatsuEmployee[] = [...employees, ...newHires]

  /** 未提出者の一覧を催促連絡用テキストとしてコピー（パターンC: リマインド支援） */
  async function copyPendingList() {
    const pending = employees.filter((e) => !subs[e.id] && !retired[e.id])
    if (!pending.length) {
      alert('未提出者はいません（全員提出済みです）。')
      return
    }
    const eff = company.deadline || defaultDeadline
    const lines = [
      `【${company.name}】年末調整 書類の未提出者（${pending.length}名）`,
      ...(eff ? [`提出期限: ${eff.replace(/-/g, '/')}`] : []),
      '',
      ...pending.map((e) => `・${e.lastName} ${e.firstName}`),
      '',
      'お手数ですが、上記の方へ提出のお声がけをお願いいたします。',
    ]
    const text = lines.join('\n')
    try {
      await navigator.clipboard.writeText(text)
      alert('未提出者一覧をコピーしました。メール等に貼り付けて会社のご担当者へお送りください。')
    } catch {
      window.prompt('コピーしてください', text)
    }
  }

  async function viewFiles(emp: NenmatsuEmployee) {
    // 同じ人のボタンをもう一度押したら閉じる
    if (files?.empId === emp.id) { setFiles(null); return }
    try {
      const items = await listEmployeeFiles(yearId, company.clientId, emp.id)
      setFiles({ empId: emp.id, emp: `${emp.lastName} ${emp.firstName}`, items })
    } catch (e) {
      alert('ファイルの取得に失敗しました：' + (e instanceof Error ? e.message : ''))
    }
  }

  /** テスト提出・誤提出の取消（画像・申告内容を削除して未提出に戻す）。
   *  画像まで消えて戻せないので、ボタン1回では実行しない：確認ダイアログ（cancelAsk）で
   *  「取消」と入力したときだけ実行する（氏名の入力にしないのは、髙・﨑など打ちにくい字があるため） */
  async function removeSubmission(emp: NenmatsuEmployee) {
    const name = `${emp.lastName} ${emp.firstName}`.trim()
    setZipMsg(`${name} さんの提出を取り消しています...`)
    try {
      await deleteSubmission(yearId, company.clientId, emp.id)
      setSubs((prev) => {
        const next = { ...prev }
        delete next[emp.id]
        return next
      })
      setFiles(null)
      setDeclView(null)
    } catch (e) {
      alert('取消に失敗しました：' + (e instanceof Error ? e.message : ''))
    }
    setZipMsg('')
  }

  async function downloadOne(emp: NenmatsuEmployee, rec: SubmissionRecord) {
    setZipMsg(`${emp.lastName}${emp.firstName} さんのファイルを準備中...`)
    try {
      const JSZip = (await import('jszip')).default
      const zip = new JSZip()
      const blobs = await getFileBlobs(rec.paths || [])
      blobs.forEach((b) => zip.file(niceFileName(b.name), b.blob))
      const out = await zip.generateAsync({ type: 'blob' })
      saveBlob(out, `${safe(company.name)}_${safe(emp.lastName + emp.firstName)}.zip`)
    } catch (e) {
      alert('一括ダウンロードに失敗しました：' + (e instanceof Error ? e.message : ''))
    }
    setZipMsg('')
  }

  /** 全員一括DL。flat=false: 従業員ごとのフォルダに分ける／flat=true: 会社名フォルダ1つに「社員名_書類名」で格納 */
  async function downloadAll(flat: boolean) {
    const targets = displayEmployees
      .map((e) => ({ e, rec: subs[e.id] }))
      .filter((x) => x.rec && (x.rec.paths || []).length > 0)
    if (!targets.length) {
      alert('ダウンロードできるファイルがありません。')
      return
    }
    try {
      const JSZip = (await import('jszip')).default
      const zip = new JSZip()
      const flatFolder = flat ? zip.folder(safe(company.name)) : null
      let i = 0
      for (const { e, rec } of targets) {
        setZipMsg(`まとめています... (${++i}/${targets.length})`)
        const empName = safe(`${e.lastName}${e.firstName}`)
        const blobs = await getFileBlobs(rec.paths || [])
        if (flat) {
          blobs.forEach((b) => flatFolder?.file(`${empName}_${niceFileName(b.name)}`, b.blob))
        } else {
          const folder = zip.folder(empName)
          blobs.forEach((b) => folder?.file(niceFileName(b.name), b.blob))
        }
      }
      setZipMsg('ZIPを作成中...')
      const out = await zip.generateAsync({ type: 'blob' })
      saveBlob(out, `${safe(company.name)}_年末調整_${yearId}${flat ? '_全員' : ''}.zip`)
    } catch (e) {
      alert('一括ダウンロードに失敗しました：' + (e instanceof Error ? e.message : ''))
    }
    setZipMsg('')
  }

  /** 申告内容のExcel出力。emp指定時はその1名、未指定は提出済み全員 */
  async function downloadDeclarations(one?: NenmatsuEmployee) {
    // 一括のときはCSVを取り込んだときの並び（会計ソフトの社員順）で出す。本年入社（名簿に無い人）は最後。
    // 画面とスマホの並びはフリガナ順のまま
    const ordered = one ? [one] : [...employees].sort(byCsvOrder).concat(newHires)
    const targets = ordered
      .map((e) => ({ e, rec: subs[e.id] }))
      .filter((x) => x.rec?.declaration)
    if (!targets.length) {
      alert('申告内容の登録がありません。')
      return
    }
    setZipMsg('申告内容のExcelを作成中...')
    try {
      const fy = FY_BY_ID[yearId]
      // 変更前＝従業員がスマホで最初に見た内容。①前年の提出 ②会社の登録内容（CSV）の順で選ぶ
      const py = prevYearId(yearId)
      let prevSubs: Record<string, SubmissionRecord> = {}
      if (py) { try { prevSubs = await loadSubmissions(py, company.clientId) } catch { /* 前年が無ければ比較なし */ } }
      const prevLabel = py ? `令和${py.replace(/^R/, '')}年度の提出` : ''
      const entries: DeclarationExcelEntry[] = targets.map(({ e, rec }) => {
        const pd = prevSubs[e.id]?.declaration
        let baseline: Baseline | undefined
        if (pd) baseline = baselineFromDeclaration(pd, prevLabel)
        else {
          const pre = prefillFromCsv(e)
          if (hasCsvPrefill(pre)) {
            baseline = baselineFromCsv(pre, '会社の登録内容', {
              lastName: e.lastName, firstName: e.firstName,
              kanaLast: e.kanaLast, kanaFirst: e.kanaFirst, birth: e.birth,
            })
            // 本人の状態・配偶者などが初期表示されていなかった頃の提出は、空欄を「要確認」で出す
            const at = Date.parse(rec!.submittedAt || '')
            if (!isNaN(at) && at < CSV_SELF_PREFILL_SINCE) baseline.legacyCsv = true
          }
        }
        return {
          employeeName: `${e.lastName} ${e.firstName}`.trim(),
          decl: rec!.declaration!,
          submittedAt: rec!.submittedAt,
          isNewHire: e.isNewHire,
          baseline,
        }
      })
      const blob = await buildDeclarationExcelBlob(entries, {
        companyName: company.name,
        fyLabel: fy?.label || yearId,
        fyGregorian: fy?.gregorian || new Date().getFullYear(),
      })
      const suffix = one ? safe(`${one.lastName}${one.firstName}`) : '全員'
      saveBlob(blob, `${safe(company.name)}_申告内容_${yearId}_${suffix}.xlsx`)
    } catch (e) {
      alert('Excelの作成に失敗しました：' + (e instanceof Error ? e.message : ''))
    }
    setZipMsg('')
  }

  return (
    <Overlay onClose={onClose} wide>
      <h2 className="font-bold text-gray-800 mb-1">{company.name} — 提出状況</h2>
      <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
        <p className="text-xs text-gray-500">
          提出済みの従業員はファイルをアプリ内で閲覧・人別/全員一括でダウンロードできます。
        </p>
        <div className="flex gap-2 flex-wrap">
          <button
            onClick={copyPendingList}
            disabled={!!zipMsg || loading}
            title="未提出者の氏名一覧を、会社への催促連絡用テキストとしてコピーします"
            className="px-3 py-1.5 text-xs border border-amber-300 text-amber-700 rounded hover:bg-amber-50 disabled:opacity-50 whitespace-nowrap"
          >
            📋 未提出者をコピー
          </button>
          <button
            onClick={() => setDriveOpen(true)}
            disabled={!!zipMsg}
            className="px-3 py-1.5 text-xs border border-emerald-300 text-emerald-700 rounded hover:bg-emerald-50 disabled:opacity-50 whitespace-nowrap"
          >
            📁 控除証明書の写真をDriveへ
          </button>
          <button
            onClick={() => downloadAll(false)}
            disabled={!!zipMsg}
            title="従業員ごとのフォルダに分けてZIPにまとめます"
            className="px-3 py-1.5 text-xs bg-green-600 text-white rounded hover:bg-green-700 disabled:opacity-50 whitespace-nowrap"
          >
            控除証明書の写真ZIP（従業員ごと）
          </button>
          <button
            onClick={() => downloadAll(true)}
            disabled={!!zipMsg}
            title="会社名のフォルダ1つに、全員のファイルを「社員名_書類名」で格納します"
            className="px-3 py-1.5 text-xs bg-green-600 text-white rounded hover:bg-green-700 disabled:opacity-50 whitespace-nowrap"
          >
            控除証明書の写真ZIP（1フォルダ）
          </button>
          <button
            onClick={() => downloadDeclarations()}
            disabled={!!zipMsg}
            title="全員の申告内容（本人・配偶者・扶養親族）を1つのExcelにまとめます。前年（または会社の登録）から変わった所に色が付きます"
            className="ml-2 px-3 py-1.5 text-xs bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50 whitespace-nowrap"
          >
            マル扶情報Excel（変更点つき）
          </button>
        </div>
      </div>

      {driveOpen && (
        <DriveSaveDialog
          title={`${company.name}／年末調整（${yearId}）の提出ファイルを、従業員ごとのフォルダに分けて保存します`}
          getFiles={async (onProgress) => {
            const targets = displayEmployees
              .map((e) => ({ e, rec: subs[e.id] }))
              .filter((x) => x.rec && (x.rec.paths || []).length > 0)
            if (!targets.length) throw new Error('保存できるファイルがありません（提出済みの従業員がいません）')
            const out: { name: string; blob: Blob; folder?: string }[] = []
            let i = 0
            for (const { e, rec } of targets) {
              onProgress(`ファイルを取得しています... (${++i}/${targets.length}) ${e.lastName}${e.firstName}`)
              const blobs = await getFileBlobs(rec.paths || [])
              for (const b of blobs) {
                out.push({ name: niceFileName(b.name), blob: b.blob, folder: safe(`${e.lastName}${e.firstName}`) })
              }
            }
            return out
          }}
          onClose={() => setDriveOpen(false)}
        />
      )}
      {zipMsg && (
        <div className="text-xs bg-blue-50 border border-blue-200 text-blue-800 rounded px-3 py-2 mb-2">
          {zipMsg}
        </div>
      )}
      {err && (
        <div className="text-sm bg-red-50 border border-red-200 text-red-700 rounded px-3 py-2 mb-3">
          {err}
        </div>
      )}
      {loading ? (
        <p className="text-sm text-gray-500 py-6 text-center">読み込み中...</p>
      ) : displayEmployees.length === 0 ? (
        <p className="text-sm text-gray-500 py-6 text-center">
          従業員が未取込です。CSVを取り込んでください。
        </p>
      ) : (
        <div className="overflow-x-auto">
        <table className="w-full text-sm min-w-[640px] md:min-w-0">
          <thead className="sticky top-0 z-10">
            <tr className="bg-gray-100 text-gray-500">
              <th className="text-left px-3 py-2 bg-gray-100">氏名</th>
              {DOC_COLS.map((c) => (
                <th key={c.key} className="text-center px-1 py-2 w-11 bg-gray-100" title={DOC_BY_KEY[c.key]?.name || c.key}>{c.label}</th>
              ))}
              <th className="text-right px-3 py-2 bg-gray-100"></th>
            </tr>
          </thead>
          <tbody>
            {displayEmployees.map((e) => {
              const rec = subs[e.id]
              const showDecl = declView?.empId === e.id
              const showFiles = files?.empId === e.id
              return (
                <Fragment key={e.id}>
                <tr className="border-t border-gray-100">
                  <td className="px-3 py-2 text-gray-800 whitespace-nowrap">
                    {e.lastName} {e.firstName}
                    {e.isNewHire && (
                      <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 text-[10px] font-bold align-middle">本年入社</span>
                    )}
                    {rec?.declaration?.taxCategory === 'otsu' && (
                      <span className="ml-1.5 px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 text-[10px] font-bold align-middle"
                        title="他の会社で年末調整をする方（乙欄）。この会社では年末調整を行わない">乙</span>
                    )}
                  </td>
                  {rec?.declaration?.taxCategory === 'otsu' ? (
                    <td colSpan={DOC_COLS.length} className="px-3 py-2 text-center text-slate-500 text-xs">乙欄・書類不要</td>
                  ) : rec ? (
                    DOC_COLS.map((c) => {
                      const n = (rec.docs || {})[c.key] || 0
                      return (
                        <td key={c.key} className="px-1 py-2 text-center" title={`${DOC_BY_KEY[c.key]?.name || c.key}${n ? `（${n}枚）` : ''}`}>
                          {n ? <span className="text-green-600 font-bold">○</span> : <span className="text-gray-300">－</span>}
                        </td>
                      )
                    })
                  ) : retired[e.id] ? (
                    <td colSpan={DOC_COLS.length} className="px-3 py-2 text-center text-gray-400 text-xs">退職（提出不要）</td>
                  ) : (
                    <td colSpan={DOC_COLS.length} className="px-3 py-2 text-center text-gray-300">未提出</td>
                  )}
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    <span className="inline-flex gap-1.5 items-center">
                      {!rec && !e.isNewHire && (
                        <label
                          className={`inline-flex items-center gap-1 px-2 py-1 text-xs rounded border cursor-pointer ${retired[e.id] ? 'border-gray-400 bg-gray-100 text-gray-700' : 'border-gray-200 text-gray-500 hover:bg-gray-50'}`}
                          title="今年退職した方に印を付けると、未提出に数えなくなります（未提出者のコピー・確認シート・チェック表・まとめメールからも外れます）"
                        >
                          <input type="checkbox" checked={!!retired[e.id]} onChange={(ev) => toggleRetired(e, ev.target.checked)} className="w-3.5 h-3.5" />
                          退職
                        </label>
                      )}
                      {rec?.declaration && (
                        <>
                          <button
                            onClick={() =>
                              setDeclView(declView?.empId === e.id ? null : { empId: e.id, name: `${e.lastName} ${e.firstName}`, decl: rec.declaration! })
                            }
                            className="px-3 py-1 text-xs border border-gray-300 rounded hover:bg-gray-50 whitespace-nowrap"
                          >
                            マル扶を見る
                          </button>
                          <button
                            onClick={() => downloadDeclarations(e)}
                            disabled={!!zipMsg}
                            title="この従業員の申告内容（本人・配偶者・扶養親族）をExcelでダウンロード。変わった所に色が付きます"
                            className="px-3 py-1 text-xs border border-indigo-300 text-indigo-700 rounded hover:bg-indigo-50 disabled:opacity-50 whitespace-nowrap"
                          >
                            マル扶Excel
                          </button>
                        </>
                      )}
                      {rec && (rec.paths || []).length > 0 && (
                        <>
                          <button
                            onClick={() => viewFiles(e)}
                            className="px-3 py-1 text-xs border border-gray-300 rounded hover:bg-gray-50 whitespace-nowrap"
                          >
                            控除証明書を見る
                          </button>
                          <button
                            onClick={() => downloadOne(e, rec)}
                            disabled={!!zipMsg}
                            className="px-3 py-1 text-xs border border-gray-300 rounded hover:bg-gray-50 disabled:opacity-50 whitespace-nowrap"
                          >
                            控除証明書ZIP
                          </button>
                        </>
                      )}
                      {rec && (
                        <button
                          onClick={() => { setCancelAsk(e); setCancelInput('') }}
                          disabled={!!zipMsg}
                          title="テスト提出・誤提出の取消。画像と申告内容を削除して未提出に戻します"
                          className="px-3 py-1 text-xs border border-red-300 text-red-600 rounded hover:bg-red-50 disabled:opacity-50"
                        >
                          提出取消
                        </button>
                      )}
                    </span>
                  </td>
                </tr>
                {/* マル扶・控除証明書はその人の行のすぐ下に開く（一番下に出すと、誰の分か見失うため） */}
                {showDecl && declView && (
                  <tr className="bg-indigo-50/40">
                    <td colSpan={DOC_COLS.length + 2} className="px-3">
                      <div className="py-3">
                        <div className="flex items-center justify-between mb-2">
                          <h3 className="font-semibold text-sm text-gray-800">{declView.name} 様 の申告内容</h3>
                          <button onClick={() => setDeclView(null)} className="text-xs text-gray-500">
                            閉じる
                          </button>
                        </div>
                        <DeclarationView decl={declView.decl} fyGregorian={fyGregorian} />
                      </div>
                    </td>
                  </tr>
                )}
                {showFiles && files && (
                  <tr className="bg-gray-50">
                    <td colSpan={DOC_COLS.length + 2} className="px-3">
                      <div className="py-3">
                        <div className="flex items-center justify-between mb-2">
                          <h3 className="font-semibold text-sm text-gray-800">{files.emp} 様 のファイル</h3>
                          <button onClick={() => setFiles(null)} className="text-xs text-gray-500">
                            閉じる
                          </button>
                        </div>
                        {files.items.length === 0 ? (
                          <p className="text-sm text-gray-500">ファイルがありません。</p>
                        ) : (
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                            {files.items.map((f) => (
                              <div key={f.name} className="border border-gray-200 rounded-lg overflow-hidden">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img src={f.url} alt={f.name} className="w-full h-32 object-cover bg-gray-50" />
                                <div className="flex items-center justify-between px-2 py-1.5 text-[11px]">
                                  <span className="truncate">{f.name}</span>
                                  <a
                                    href={f.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    download={f.name}
                                    className="text-blue-600 shrink-0 ml-1"
                                  >
                                    DL
                                  </a>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
        </div>
      )}

      {cancelAsk && (() => {
        const emp = cancelAsk
        const rec = subs[emp.id]
        const name = `${emp.lastName} ${emp.firstName}`.trim()
        const imgs = rec?.paths?.length || 0
        const ok = cancelInput.trim() === '取消'
        const close = () => { setCancelAsk(null); setCancelInput('') }
        return (
          <div
            className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4"
            onMouseDown={(ev) => { if (ev.target === ev.currentTarget) close() }}
          >
            <div className="bg-white rounded-2xl p-6 max-w-md w-full shadow-xl" onClick={(ev) => ev.stopPropagation()}>
              <h3 className="font-bold text-red-700 mb-2">⚠ 本当に提出を取り消しますか？</h3>
              <div className="text-sm text-gray-800 mb-3">
                <b>{name}</b> さん{rec?.submittedAt ? `（${new Date(rec.submittedAt).toLocaleString('ja-JP')} 提出）` : ''}
              </div>
              <ul className="text-[13px] text-gray-700 bg-red-50 border border-red-200 rounded-lg p-3 mb-3 space-y-1 list-disc pl-6">
                <li>提出された画像{imgs ? `（${imgs}枚）` : ''}と申告内容を<b>すべての端末から削除</b>します</li>
                <li>この操作は<b className="text-red-700">元に戻せません</b></li>
                <li>「未提出」の状態に戻り、本人は同じURLからもう一度提出できます</li>
              </ul>
              <label className="block text-[13px] text-gray-700 mb-1">
                取り消す場合は、下の欄に <b className="text-red-700">取消</b> と入力してください
              </label>
              <input
                autoFocus
                value={cancelInput}
                onChange={(ev) => setCancelInput(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Escape') close()
                  if (ev.key === 'Enter' && ok) { close(); void removeSubmission(emp) }
                }}
                placeholder="取消"
                className="w-full border border-gray-300 rounded px-3 py-2 text-sm mb-4"
              />
              <div className="flex justify-end gap-2">
                <button onClick={close} className="px-4 py-2 bg-gray-200 text-gray-800 rounded text-sm">
                  やめる
                </button>
                <button
                  onClick={() => { if (!ok) return; close(); void removeSubmission(emp) }}
                  disabled={!ok}
                  className="px-4 py-2 bg-red-600 text-white rounded text-sm disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  提出を取り消す
                </button>
              </div>
            </div>
          </div>
        )
      })()}
    </Overlay>
  )
}

function DeclarationView({ decl, fyGregorian }: { decl: Declaration; fyGregorian: number }) {
  const Row = ({ k, v }: { k: string; v: string }) => (
    <div className="flex gap-2 text-[12px] py-0.5">
      <span className="text-gray-400 w-28 shrink-0">{k}</span>
      <span className="text-gray-800 break-all">{v || '—'}</span>
    </div>
  )
  return (
    <div className="text-sm space-y-3">
      {decl.taxCategory === 'otsu' && (
        <div className="text-xs bg-slate-100 border border-slate-300 text-slate-800 rounded px-2 py-1">
          <b>乙欄</b>：本人が「この会社では年末調整を行わない（他の会社で行う）」を選択。
          扶養親族等・控除証明書は提出されていません。住所は源泉徴収票用に確認済みです。
        </div>
      )}
      {!decl.isNewHire && decl.noChange && (
        <div className="text-xs bg-green-50 border border-green-200 text-green-700 rounded px-2 py-1">
          本人が「前年と相違ありません」を選択
        </div>
      )}
      {decl.isNewHire && (
        <div className="text-xs bg-amber-50 border border-amber-200 text-amber-700 rounded px-2 py-1">
          本年入社（新規申告）{decl.hireDate ? `・入社日 ${decl.hireDate}` : ''}
          {decl.hasPrevJob === true ? '・前職あり' : decl.hasPrevJob === false ? '・前職なし' : ''}
        </div>
      )}
      {decl.isNewHire && decl.prevJobNoSlip && (
        <div className="text-xs bg-red-50 border border-red-200 text-red-700 rounded px-2 py-1">
          ⚠ 前職の源泉徴収票を入手できないまま提出（本人が確定申告する旨を案内済み）。年末調整に前職分を含めないでください。
        </div>
      )}
      <div>
        <div className="font-semibold text-gray-700 mb-1">本人</div>
        <Row k="氏名" v={`${decl.lastName} ${decl.firstName}`} />
        <Row k="フリガナ" v={`${decl.kanaLast} ${decl.kanaFirst}`} />
        <Row k="生年月日" v={decl.birth} />
        <Row k="住所" v={`〒${decl.postal} ${decl.address}`} />
        <Row k="世帯主" v={`${decl.householder}（${decl.householderRelation}）`} />
        <Row k="障害者区分" v={decl.selfDisability} />
        <Row k="寡婦/ひとり親" v={decl.widow} />
        <Row k="勤労学生" v={decl.workingStudent ? '該当' : '非該当'} />
      </div>
      <div>
        <div className="font-semibold text-gray-700 mb-1">配偶者</div>
        {decl.spouse.exists ? (
          <>
            <Row k="氏名" v={decl.spouse.name} />
            <Row k="生年月日" v={decl.spouse.birth} />
            <Row k="年収" v={decl.spouse.income ? `${numYen(decl.spouse.income).toLocaleString('ja-JP')}円` : ''} />
            <Row k="控除区分" v={spouseCategory(decl.spouse)} />
          </>
        ) : (
          <div className="text-[12px] text-gray-400">なし</div>
        )}
      </div>
      <div>
        <div className="font-semibold text-gray-700 mb-1">扶養親族（{decl.dependents.length}名）</div>
        {decl.dependents.length === 0 ? (
          <div className="text-[12px] text-gray-400">なし</div>
        ) : (
          decl.dependents.map((dep, i) => (
            <div key={i} className="border border-gray-100 rounded p-2 mb-1.5">
              <Row k="氏名・続柄" v={`${dep.name}（${dep.relation}）`} />
              <Row k="生年月日" v={dep.birth} />
              <Row k="年収" v={dep.income ? `${numYen(dep.income).toLocaleString('ja-JP')}円` : ''} />
              <Row k="同居" v={dep.liveTogether ? '同居' : '別居'} />
              <Row k="障害者区分" v={dep.disability} />
              <Row k="控除区分" v={dependentCategory(dep, fyGregorian)} />
            </div>
          ))
        )}
      </div>
    </div>
  )
}
