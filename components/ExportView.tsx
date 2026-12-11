'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { downloadXlsx, type XlsxSheet } from '@/lib/xlsx';
import {
  jamLemburAngka, jamTeksMenit, menitLembur, PILLAR_LABEL, platformDef, ringkasBlokJam,
  sesiLembur, statusDef, TEAM_LABEL,
  type Account, type ContentCategory, type ContentStatus, type OvertimeRequest,
  type Profile, type Project, type Team, type TeamMember,
} from '@/lib/types';

/**
 * Ekspor data Alpha ke satu berkas .xlsx.
 *
 * Tiap modul jadi satu sheet terpisah. Jumlah baris dihitung DULU sebelum
 * diunduh supaya tidak ada kejutan berkas kosong — ini permintaan langsung
 * dari Mas Dik: "setelah dipencet export, muncul apa yang mau diekspor".
 *
 * Catatan penting soal ID: kolom seperti project_id / account_id / category_id
 * SELALU diterjemahkan jadi nama sebelum ditulis ke Excel. Kalau tidak, isi
 * berkasnya penuh UUID dan tidak ada gunanya buat orang non-teknis.
 */

// -------------------------------------------------------------- util tanggal

/** Tanggal lokal (WIB), bukan UTC. toISOString() menggeser konten larut malam. */
function dayStr(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function shiftDays(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return dayStr(d);
}

function firstOfMonth(): string {
  const d = new Date();
  return dayStr(new Date(d.getFullYear(), d.getMonth(), 1));
}

type RangeKey = 'all' | 'today' | 'd7' | 'd30' | 'month' | 'custom';

const RANGES: { key: RangeKey; label: string }[] = [
  { key: 'all', label: 'Semua' },
  { key: 'today', label: 'Hari ini' },
  { key: 'd7', label: '7 hari' },
  { key: 'd30', label: '30 hari' },
  { key: 'month', label: 'Bulan ini' },
  { key: 'custom', label: 'Pilih tanggal' },
];

// ------------------------------------------------------------------- modul

type ModKey =
  | 'konten' | 'request' | 'lembur' | 'budget'
  | 'sebaran' | 'komplain' | 'recap' | 'akun' | 'anggota';

interface ModuleDef {
  key: ModKey;
  label: string;
  sheet: string;
  table: string;
  /** Kolom tanggal yang dipakai untuk penyaringan rentang. null = tidak bisa disaring tanggal. */
  dateCol: string | null;
  /** Punya kolom project_id atau tidak. Komplain misalnya tidak punya. */
  hasProject: boolean;
  desc: string;
}

const MODULES: ModuleDef[] = [
  {
    key: 'konten', label: 'Konten (Board Pipeline)', sheet: 'Konten',
    table: 'contents', dateCol: 'publish_date', hasProject: true,
    desc: 'Disaring berdasarkan Tanggal tayang',
  },
  {
    key: 'request', label: 'Request Konten', sheet: 'Request Konten',
    table: 'content_requests', dateCol: 'created_at', hasProject: true,
    desc: 'Permintaan konten dari Project Manager',
  },
  {
    key: 'lembur', label: 'Lembur', sheet: 'Lembur',
    table: 'overtime_requests', dateCol: 'work_date', hasProject: true,
    desc: 'Disaring berdasarkan tanggal kerja · + sheet Rekap Lembur (total jam per orang)',
  },
  {
    /**
     * Disaring pakai `tanggal_pengajuan`, BUKAN `created_at`.
     *
     * Sejak v4 (9 Des 2026) layar Budget punya kolom Tanggal pengajuan yang
     * boleh dimundurkan — karena pengajuan sering lewat WhatsApp dulu dan baru
     * ditulis di Alpha besok harinya. Selama ekspor masih menyaring pakai
     * created_at, pengajuan tanggal 30 yang dicatat tanggal 1 jatuh di bulan
     * yang salah, dan rekap bulanannya tidak pernah cocok dengan layarnya.
     *
     * `tanggal_pengajuan` bertipe DATE (bukan timestamp), jadi dia ikut jalur
     * perbandingan tanggal polos di buildQuery — sama seperti work_date dan
     * publish_date.
     */
    key: 'budget', label: 'Pengajuan Budget', sheet: 'Budget',
    table: 'budget_requests', dateCol: 'tanggal_pengajuan', hasProject: true,
    desc: 'Disaring berdasarkan Tanggal pengajuan · termasuk status persetujuan & pembayaran',
  },
  {
    key: 'sebaran', label: 'Sebaran Harian', sheet: 'Sebaran Harian',
    table: 'distribution_logs', dateCol: 'created_at', hasProject: true,
    desc: 'Laporan sebaran per grup',
  },
  {
    key: 'komplain', label: 'Komplain', sheet: 'Komplain',
    table: 'complaints', dateCol: 'created_at', hasProject: false,
    desc: 'Tidak terikat project — filter project diabaikan',
  },
  {
    key: 'recap', label: 'Recap Report', sheet: 'Recap Report',
    table: 'recap_reports', dateCol: 'created_at', hasProject: true,
    desc: 'Daftar berkas rekap yang diunggah',
  },
  {
    key: 'akun', label: 'Akun Media', sheet: 'Akun Media',
    table: 'accounts', dateCol: null, hasProject: true,
    desc: 'Data induk — tidak terpengaruh rentang tanggal',
  },
  {
    key: 'anggota', label: 'Anggota Tim', sheet: 'Anggota Tim',
    table: 'team_members', dateCol: null, hasProject: false,
    desc: 'Data induk — tidak terpengaruh project & tanggal',
  },
];

const DEFAULT_PICK: ModKey[] = ['konten'];

/**
 * Besar satu tarikan data.
 *
 * PostgREST MEMOTONG hasil di 1.000 baris kalau permintaannya tidak menyebut
 * .range() — tanpa error, tanpa tanda apa pun di jaringan maupun di layar.
 *
 * Akibatnya ekspor berbohong dalam diam: angka di layar dihitung lewat
 * `count: exact` sehingga BENAR, lalu berkas yang terunduh cuma berisi 1.000
 * baris pertama. Per 11 Desember 2026 tabel `contents` berisi 3.194 baris —
 * 2.194 di antaranya tidak pernah ikut terunduh, dan tidak ada satu pun
 * petunjuk bahwa ada yang hilang.
 *
 * Jadi data ditarik bertahap sampai habis. Pola yang sama dipakai Board sejak
 * v6; lihat Board.tsx untuk cerita lengkapnya.
 */
const POTONG = 1000;

/** Sabuk pengaman supaya salah hitung tidak berubah jadi perulangan tak berujung. */
const BATAS_AMAN = 200000;

// -------------------------------------------------------------------- UI

function Chip({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="range-tab"
      style={{
        padding: '6px 12px', borderRadius: 8, fontSize: 12.5, fontWeight: 700,
        border: `1px solid ${active ? 'var(--accent)' : 'var(--border-strong)'}`,
        background: active ? 'var(--accent-soft)' : 'transparent',
        color: active ? 'var(--accent)' : 'var(--text-2)',
      }}
    >
      {label}
    </button>
  );
}

interface Props {
  profile: Profile | null;
  projects: Project[];
  accounts: Account[];
  projectFilter: string;
}

export default function ExportView({ profile, projects, accounts, projectFilter }: Props) {
  const [projectId, setProjectId] = useState<string>(projectFilter || 'all');
  const [range, setRange] = useState<RangeKey>('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [picked, setPicked] = useState<ModKey[]>(DEFAULT_PICK);
  const [counts, setCounts] = useState<Record<string, number | null>>({});
  const [counting, setCounting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  // Sidebar berganti project → ikut berubah, kecuali user sudah memilih sendiri.
  useEffect(() => { setProjectId(projectFilter || 'all'); }, [projectFilter]);

  const bounds = useMemo<{ from: string | null; to: string | null }>(() => {
    const today = dayStr(new Date());
    switch (range) {
      case 'today': return { from: today, to: today };
      case 'd7': return { from: shiftDays(6), to: today };
      case 'd30': return { from: shiftDays(29), to: today };
      case 'month': return { from: firstOfMonth(), to: today };
      case 'custom': return { from: from || null, to: to || null };
      default: return { from: null, to: null };
    }
  }, [range, from, to]);

  /**
   * Menyusun query dasar sebuah modul. Dipakai bersama oleh penghitung jumlah
   * dan pengambil data — supaya angka yang ditampilkan dan isi berkas TIDAK
   * mungkin berbeda aturan penyaringannya.
   */
  const buildQuery = useCallback((m: ModuleDef, headOnly: boolean) => {
    let q = headOnly
      ? supabase.from(m.table).select('*', { count: 'exact', head: true })
      : supabase.from(m.table).select('*');

    /**
     * Lembur boleh mencantumkan BANYAK project sekaligus, disimpan di larik
     * `project_ids`. Kolom `project_id` cuma menyimpan yang PERTAMA dipilih,
     * warisan dari sebelum fitur banyak-project ada.
     *
     * Menyaring dengan `.eq('project_id', ...)` berarti lembur hanya ketemu
     * lewat project pertamanya. Dari 556 pasangan lembur-project yang ada,
     * 342 di antaranya TIDAK PERNAH muncul saat ekspor disaring per project.
     * Jadi rekap jam per project selama ini kurang hitung, diam-diam.
     *
     * `.contains()` mencocokkan seluruh isi larik, jadi lembur ketemu lewat
     * project keberapa pun. Modul lain tetap `.eq()` karena memang cuma
     * punya satu project.
     */
    if (m.hasProject && projectId !== 'all') {
      q = m.table === 'overtime_requests'
        ? q.contains('project_ids', [projectId])
        : q.eq('project_id', projectId);
    }

    if (m.dateCol && bounds.from) {
      // Kolom bertipe timestamp perlu jam, kolom bertipe date tidak.
      // created_at satu-satunya yang timestamp di daftar ini; publish_date,
      // work_date dan tanggal_pengajuan semuanya DATE polos.
      //
      // Kalau timestamp dibandingkan tanpa jam, batas atasnya terbaca
      // 00:00:00 dan data hari terakhir jam 10 pagi ikut terbuang.
      const isTs = m.dateCol === 'created_at';
      q = q.gte(m.dateCol, isTs ? `${bounds.from}T00:00:00` : bounds.from);
      if (bounds.to) q = q.lte(m.dateCol, isTs ? `${bounds.to}T23:59:59.999` : bounds.to);
    }
    return q;
  }, [projectId, bounds]);

  /**
   * Menarik SELURUH baris sebuah modul, bertahap, sampai habis.
   *
   * Urutan WAJIB dipatok. Tanpa .order(), PostgREST tidak menjamin urutan
   * apa pun antar permintaan, jadi halaman kedua bisa memuat baris yang
   * sudah terbawa di halaman pertama sekaligus melewatkan baris lain.
   * Dipatok dua tingkat: kolom tanggal modulnya (terbaru di atas) lalu id
   * sebagai pemutus seri, karena banyak baris berbagi tanggal yang sama.
   *
   * Kalau satu tarikan gagal di tengah jalan, yang sudah masuk TIDAK dibuang —
   * ekspor setengah jauh lebih berguna daripada berkas kosong, asal orangnya
   * diberi tahu bahwa isinya tidak utuh.
   */
  const ambilSemua = useCallback(async (
    m: ModuleDef,
  ): Promise<{ rows: Record<string, unknown>[]; error: { message: string } | null }> => {
    const kumpul: Record<string, unknown>[] = [];
    const kolomUrut = m.dateCol || 'created_at';

    for (let mulai = 0; mulai < BATAS_AMAN; mulai += POTONG) {
      const { data, error } = await buildQuery(m, false)
        .order(kolomUrut, { ascending: false })
        .order('id', { ascending: true })
        .range(mulai, mulai + POTONG - 1);

      if (error) return { rows: kumpul, error };

      const potongan = (data as Record<string, unknown>[]) || [];
      for (let i = 0; i < potongan.length; i++) kumpul.push(potongan[i]);
      if (potongan.length < POTONG) break;
    }

    return { rows: kumpul, error: null };
  }, [buildQuery]);

  // Hitung ulang jumlah baris tiap kali filter berubah.
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      setCounting(true);
      const next: Record<string, number | null> = {};
      await Promise.all(MODULES.map(async (m) => {
        try {
          const { count, error } = await buildQuery(m, true);
          next[m.key] = error ? null : (count ?? 0);
        } catch {
          next[m.key] = null;
        }
      }));
      if (!cancelled) { setCounts(next); setCounting(false); }
    };
    void run();
    return () => { cancelled = true; };
  }, [buildQuery]);

  const toggle = (k: ModKey) =>
    setPicked((p) => (p.includes(k) ? p.filter((x) => x !== k) : [...p, k]));

  const allPicked = picked.length === MODULES.length;
  const toggleAll = () => setPicked(allPicked ? [] : MODULES.map((m) => m.key));

  const totalRows = picked.reduce((a, k) => a + (counts[k] ?? 0), 0);

  // ------------------------------------------------------- penerjemah ID

  const projName = useCallback(
    (id: string | null) => (id ? (projects.find((p) => p.id === id)?.name ?? '(project terhapus)') : ''),
    [projects],
  );
  const accHandle = useCallback(
    (id: string | null) => (id ? (accounts.find((a) => a.id === id)?.handle ?? '(akun terhapus)') : ''),
    [accounts],
  );

  const doExport = async () => {
    setErr(''); setMsg(''); setBusy(true);
    try {
      // Kategori diambil sekali di sini, bukan di dalam perulangan — supaya
      // tidak memanggil database berkali-kali untuk hal yang sama.
      const { data: catData } = await supabase.from('content_categories').select('*');
      const cats = (catData as ContentCategory[]) || [];
      const catName = (id: string | null) =>
        id ? (cats.find((c) => c.id === id)?.name ?? '(kategori terhapus)') : '';

      // Kolom pic_* di tabel contents menyimpan UUID dari team_members, bukan
      // nama. Tanpa peta ini, kolom PIC di Excel keluar sebagai deretan UUID
      // yang tidak berarti apa-apa buat yang membaca laporannya.
      //
      // Diambil TANPA saringan is_active — anggota yang sudah dinonaktifkan
      // tetap harus terbaca namanya di konten lama, sama seperti di Board.
      const { data: memData } = await supabase.from('team_members').select('*');
      const mems = (memData as TeamMember[]) || [];
      const picById = new Map(mems.map((x) => [x.id, x]));
      const picName = (id: string | null) => {
        if (!id) return '';
        const m = picById.get(id);
        if (!m) return '(anggota terhapus)';
        return m.is_active ? m.name : `${m.name} (nonaktif)`;
      };

      const sheets: XlsxSheet[] = [];
      const gagal: string[] = [];
      const sebagian: string[] = [];

      for (const m of MODULES) {
        if (!picked.includes(m.key)) continue;
        const { rows, error } = await ambilSemua(m);

        // Gagal total — tidak satu baris pun terbaca. Sheet-nya dilewati.
        if (error && rows.length === 0) { gagal.push(`${m.label} (${error.message})`); continue; }
        // Gagal di tengah jalan — yang sudah masuk tetap ditulis, tapi
        // orangnya HARUS diberi tahu, supaya tidak mengira berkasnya utuh.
        if (error) sebagian.push(`${m.label} (baru ${rows.length.toLocaleString('id-ID')} baris)`);

        sheets.push(sheetFor(m, rows, { projName, accHandle, catName, picName }));

        // Lembur dapat sheet kedua: total jam per orang.
        //
        // Dipisah, tidak ditempel di bawah daftar rinci, karena satu sheet yang
        // isinya dua bentuk tabel tidak bisa disaring maupun diurutkan tanpa
        // merusak salah satunya. Rekapnya dihitung dari baris yang SAMA, jadi
        // ikut penyaring project dan rentang tanggal yang sedang dipilih.
        if (m.key === 'lembur' && rows.length) sheets.push(sheetRekapLembur(rows));
      }

      if (!sheets.length) {
        setErr(gagal.length
          ? `Tidak ada yang bisa diekspor. Gagal: ${gagal.join('; ')}`
          : 'Tidak ada data pada filter ini.');
        setBusy(false);
        return;
      }

      const namaProject = projectId === 'all' ? 'Semua-Project' : projName(projectId).replace(/\s+/g, '-');
      const stamp = dayStr(new Date());
      await downloadXlsx(`Alpha_${namaProject}_${stamp}.xlsx`, sheets);

      const jumlah = sheets.reduce((a, s) => a + s.rows.length, 0);
      setMsg(
        `Berhasil: ${sheets.length} sheet, ${jumlah.toLocaleString('id-ID')} baris.` +
        (sebagian.length ? ` Tidak utuh: ${sebagian.join('; ')}` : '') +
        (gagal.length ? ` Dilewati: ${gagal.join('; ')}` : ''),
      );
    } catch (e) {
      setErr(`Gagal membuat berkas: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const canExport = !busy && picked.length > 0 && totalRows > 0;

  return (
    <>
      <div className="topbar">
        <h2>Ekspor Data</h2>
        <span className="top-note">
          {counting ? 'menghitung…' : `${totalRows.toLocaleString('id-ID')} baris siap diekspor`}
        </span>
      </div>

      <div className="content-area">
        <div className="table-wrap" style={{ padding: 18, marginBottom: 16 }}>

          {/* ---- Project ---- */}
          <div className="section-label" style={{ marginTop: 0 }}>Project</div>
          <select
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            style={{
              width: '100%', maxWidth: 380, padding: '9px 12px', borderRadius: 9,
              background: 'var(--raised)', border: '1px solid var(--border-strong)',
              marginBottom: 18,
            }}
          >
            <option value="all">Semua project ({projects.length} aktif)</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}{p.vertical ? ` — ${p.vertical}` : ''}
              </option>
            ))}
          </select>

          {/* ---- Rentang ---- */}
          <div className="section-label">Rentang tanggal</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            {RANGES.map((r) => (
              <Chip key={r.key} active={range === r.key} label={r.label} onClick={() => setRange(r.key)} />
            ))}
          </div>

          {range === 'custom' && (
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, background: 'var(--raised)', border: '1px solid var(--border-strong)' }} />
              <span style={{ color: 'var(--text-3)' }}>sampai</span>
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, background: 'var(--raised)', border: '1px solid var(--border-strong)' }} />
            </div>
          )}

          <p style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 4 }}>
            Tiap modul disaring pakai kolom tanggalnya sendiri — konten pakai Tanggal tayang,
            lembur pakai tanggal kerja, budget pakai Tanggal pengajuan. Konten yang belum punya
            Tanggal tayang hanya ikut kalau rentangnya <strong>Semua</strong>.
          </p>
        </div>

        {/* ---- Pilihan modul ---- */}
        <div className="table-wrap" style={{ padding: 18 }}>
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: 12 }}>
            <div className="section-label" style={{ margin: 0 }}>Pilih data yang mau diekspor</div>
            <button className="btn ghost" style={{ marginLeft: 'auto', padding: '5px 12px', fontSize: 12 }}
              onClick={toggleAll}>
              {allPicked ? 'Kosongkan semua' : 'Pilih semua'}
            </button>
          </div>

          <div style={{ display: 'grid', gap: 8 }}>
            {MODULES.map((m) => {
              const n = counts[m.key];
              const on = picked.includes(m.key);
              const kosong = n === 0;
              return (
                <label
                  key={m.key}
                  style={{
                    display: 'flex', alignItems: 'flex-start', gap: 11, cursor: 'pointer',
                    padding: '11px 13px', borderRadius: 10,
                    border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`,
                    background: on ? 'var(--accent-soft)' : 'var(--raised)',
                    opacity: n === null ? 0.55 : n === undefined ? 0.7 : 1,
                  }}
                >
                  <input type="checkbox" checked={on} onChange={() => toggle(m.key)} style={{ marginTop: 2 }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 700, fontSize: 13.5 }}>{m.label}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-3)', marginTop: 2 }}>{m.desc}</div>
                  </div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 12, whiteSpace: 'nowrap',
                    color: n === null ? 'var(--red)' : kosong ? 'var(--text-3)' : 'var(--text-2)' }}>
                    {/* Urutan pengecekan WAJIB begini. Pada render pertama counts masih
                        kosong sehingga n bernilai undefined — kalau undefined tidak
                        dicegat lebih dulu, n.toLocaleString() dipanggil pada undefined
                        dan seluruh halaman mati. */}
                    {n === undefined ? '…'
                      : n === null ? 'tabel tidak terbaca'
                      : `${n.toLocaleString('id-ID')} baris`}
                  </div>
                </label>
              );
            })}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 18, flexWrap: 'wrap' }}>
            <button className="btn primary" disabled={!canExport} onClick={doExport}
              style={{ opacity: canExport ? 1 : 0.5 }}>
              {busy ? 'Menyiapkan berkas…' : '⤓ Unduh Excel'}
            </button>
            <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
              {picked.length === 0 ? 'Belum ada yang dicentang'
                : totalRows === 0 ? 'Tidak ada baris pada filter ini'
                : `${picked.length} sheet · ${totalRows.toLocaleString('id-ID')} baris`}
            </span>
          </div>

          {msg && <p style={{ marginTop: 12, fontSize: 12.5, color: 'var(--green)' }}>{msg}</p>}
          {err && <p style={{ marginTop: 12, fontSize: 12.5, color: 'var(--red)' }}>{err}</p>}

          <p style={{ marginTop: 14, fontSize: 11.5, color: 'var(--text-3)', lineHeight: 1.6 }}>
            Berkas dibuat langsung di browser — tidak ada data yang dikirim ke pihak ketiga.
            Format .xlsx, bisa dibuka di Excel maupun Google Sheets. Baris diurutkan dari yang
            terbaru, dan ditarik bertahap sampai habis — jumlah di berkas sama dengan angka di atas.
            {profile?.role !== 'superadmin' && profile?.role !== 'manager' &&
              ' Isi berkas mengikuti hak akses akunmu, jadi bisa lebih sedikit dari data sebenarnya.'}
          </p>
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------- pemetaan kolom sheet

interface Lookups {
  projName: (id: string | null) => string;
  accHandle: (id: string | null) => string;
  catName: (id: string | null) => string;
  /** Kolom pic_* menyimpan UUID team_members, bukan nama. Ini penerjemahnya. */
  picName: (id: string | null) => string;
}

/** Ambil nilai apa adanya, ubah null jadi string kosong biar sel Excel bersih. */
const v = (r: Record<string, unknown>, k: string): unknown => {
  const x = r[k];
  return x === null || x === undefined ? '' : x;
};

const ya = (x: unknown) => (x ? 'Ya' : 'Tidak');

/**
 * Daftar tautan hasil pengerjaan lembur jadi satu sel.
 *
 * Ditulis satu tautan per baris, bukan dipisah koma: koma membuat tautan
 * panjang saling menempel dan sulit disalin satu-satu.
 */
/**
 * Semua nama project sebuah lembur, dipisah koma.
 *
 * Baris lama yang dibuat sebelum fitur banyak-project ada hanya punya
 * `project_id`, jadi itu dipakai sebagai cadangan. Lembur tanpa project
 * sama sekali ditulis "— umum —", bukan dibiarkan kosong, supaya di Excel
 * terbaca sebagai keputusan, bukan data yang bolong.
 */
function namaProjectLembur(
  r: Record<string, unknown>,
  projName: (id: string | null) => string,
): string {
  const larik = Array.isArray(r.project_ids) ? (r.project_ids as string[]) : [];
  const ids = larik.length ? larik : (r.project_id ? [r.project_id as string] : []);
  if (!ids.length) return '— umum —';
  const nama: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const n = projName(ids[i]);
    if (n && nama.indexOf(n) === -1) nama.push(n);
  }
  return nama.join(', ');
}

function tautanLembur(nilai: unknown): string {
  if (!Array.isArray(nilai) || !nilai.length) return '';
  return nilai
    .map((l) => {
      const o = (l || {}) as { url?: string; label?: string };
      if (!o.url) return '';
      return o.label ? `${o.label} — ${o.url}` : o.url;
    })
    .filter(Boolean)
    .join('\n');
}

/** Potong 'T' pada timestamp supaya kolom tanggal terbaca enak di Excel. */
const tgl = (x: unknown) => (typeof x === 'string' ? x.slice(0, 10) : '');
const tglJam = (x: unknown) => (typeof x === 'string' ? x.slice(0, 16).replace('T', ' ') : '');

// ------------------------------------------------------------ durasi lembur

/**
 * Lama lembur dalam MENIT.
 *
 * Rumusnya TIDAK LAGI disalin ke sini. Dulu ada dua salinan — di sini dan di
 * OvertimeView — dan begitu satu pengajuan boleh berisi beberapa blok jam,
 * salinan itu langsung salah: selisih jam pertama ke jam terakhir menghitung
 * 09.00–10.00 + 14.00–17.00 + 19.00–22.00 sebagai 13 jam, bukan 7.
 *
 * Sumber angkanya sekarang `total_menit` dari database (trigger
 * `jaga_sesi_lembur`), dibaca lewat satu penolong bersama di lib/types.ts.
 */
function menitLemburBaris(r: Record<string, unknown>): number {
  return menitLembur(r as unknown as OvertimeRequest);
}

/**
 * Satu orang = satu baris rekap.
 *
 * Dikelompokkan menurut requester_id, BUKAN nama — dua orang bisa punya nama
 * tampilan yang sama, dan satu orang bisa berganti nama tanpa berganti akun.
 * Kalau id-nya kosong (akun sudah dihapus), namanya dipakai sebagai kunci
 * cadangan supaya riwayatnya tidak lenyap dari rekap.
 */
interface BarisRekapLembur {
  nama: string;
  /** Disimpan dalam MENIT, baru dibagi 60 saat ditulis ke sel — supaya
   *  penjumlahan blok jam tidak kehilangan menit karena pembulatan. */
  nSetuju: number; menitSetuju: number;
  nAjukan: number; menitAjukan: number;
  nTolak: number;
  total: number;
}

function sheetRekapLembur(rows: Record<string, unknown>[]): XlsxSheet {
  const peta: Record<string, BarisRekapLembur> = {};

  for (const r of rows) {
    const nama = (r.requester_name as string) || '(tanpa nama)';
    const kunci = (r.requester_id as string) || `nama:${nama}`;
    if (!peta[kunci]) {
      peta[kunci] = { nama, nSetuju: 0, menitSetuju: 0, nAjukan: 0, menitAjukan: 0, nTolak: 0, total: 0 };
    }
    const b = peta[kunci];
    const menit = menitLemburBaris(r);
    b.total += 1;
    if (r.status === 'disetujui') { b.nSetuju += 1; b.menitSetuju += menit; }
    else if (r.status === 'diajukan') { b.nAjukan += 1; b.menitAjukan += menit; }
    else if (r.status === 'ditolak') { b.nTolak += 1; }
  }

  // Object.keys + map, bukan sebaran Map — tsconfig repo ini jatuh ke ES5.
  const daftar = Object.keys(peta)
    .map((k) => peta[k])
    .sort((a, b) => b.menitSetuju - a.menitSetuju || a.nama.localeCompare(b.nama));

  const baris: Record<string, unknown>[] = daftar.map((b) => ({
    nama: b.nama,
    nSetuju: b.nSetuju,
    jamSetuju: jamLemburAngka(b.menitSetuju),
    bacaan: jamTeksMenit(b.menitSetuju),
    nAjukan: b.nAjukan,
    jamAjukan: jamLemburAngka(b.menitAjukan),
    nTolak: b.nTolak,
    total: b.total,
  }));

  // Baris TOTAL ditulis sebagai data biasa, bukan rumus Excel — supaya angkanya
  // tetap benar walau sheet-nya disalin, disaring, atau dibuka di Google Sheets.
  if (daftar.length) {
    const t = daftar.reduce(
      (a, b) => ({
        nSetuju: a.nSetuju + b.nSetuju, menitSetuju: a.menitSetuju + b.menitSetuju,
        nAjukan: a.nAjukan + b.nAjukan, menitAjukan: a.menitAjukan + b.menitAjukan,
        nTolak: a.nTolak + b.nTolak, total: a.total + b.total,
      }),
      { nSetuju: 0, menitSetuju: 0, nAjukan: 0, menitAjukan: 0, nTolak: 0, total: 0 },
    );
    baris.push({
      nama: 'TOTAL',
      nSetuju: t.nSetuju,
      jamSetuju: jamLemburAngka(t.menitSetuju),
      bacaan: jamTeksMenit(t.menitSetuju),
      nAjukan: t.nAjukan,
      jamAjukan: jamLemburAngka(t.menitAjukan),
      nTolak: t.nTolak,
      total: t.total,
    });
  }

  return {
    name: 'Rekap Lembur',
    columns: [
      { header: 'Nama', key: 'nama', width: 24 },
      { header: 'Disetujui (pengajuan)', key: 'nSetuju', width: 20 },
      { header: 'Total Jam Disetujui', key: 'jamSetuju', width: 19 },
      { header: 'Terbaca', key: 'bacaan', width: 12 },
      { header: 'Menunggu (pengajuan)', key: 'nAjukan', width: 20 },
      { header: 'Jam Menunggu', key: 'jamAjukan', width: 14 },
      { header: 'Ditolak (pengajuan)', key: 'nTolak', width: 18 },
      { header: 'Total Pengajuan', key: 'total', width: 16 },
    ],
    rows: baris,
  };
}

function sheetFor(m: ModuleDef, rows: Record<string, unknown>[], L: Lookups): XlsxSheet {
  switch (m.key) {
    case 'konten':
      return {
        name: m.sheet,
        columns: [
          { header: 'Judul', key: 'title', width: 46 },
          { header: 'Project', key: 'project', width: 20 },
          { header: 'Akun', key: 'akun', width: 20 },
          { header: 'Platform', key: 'platform', width: 13 },
          { header: 'Kategori', key: 'kategori', width: 18 },
          { header: 'Status', key: 'status', width: 14 },
          { header: 'Tanggal Tayang', key: 'tayang', width: 15 },
          { header: 'PIC Copywriter', key: 'pic_cw', width: 18 },
          { header: 'PIC Content', key: 'pic_cr', width: 18 },
          { header: 'PIC Distribution', key: 'pic_ds', width: 18 },
          { header: 'PIC Ads', key: 'pic_ad', width: 18 },
          { header: 'Link Drive', key: 'drive', width: 34 },
          { header: 'Link Post', key: 'post', width: 34 },
          { header: 'Kode Ads', key: 'ads', width: 16 },
          { header: 'Caption', key: 'caption', width: 52 },
          { header: 'Hashtag', key: 'hashtags', width: 30 },
          { header: 'Visual Hook', key: 'hook', width: 30 },
          { header: 'Potensi FYP', key: 'fyp', width: 12 },
          { header: 'Dibuat', key: 'dibuat', width: 17 },
          { header: 'Pillar (lama)', key: 'pillar', width: 16 },
        ],
        rows: rows.map((r) => ({
          title: v(r, 'title'),
          project: L.projName(r.project_id as string | null),
          akun: L.accHandle(r.account_id as string | null),
          platform: platformDef(r.platform as string | null)?.label ?? '',
          kategori: L.catName(r.category_id as string | null),
          status: statusDef(r.status as ContentStatus).label,
          tayang: v(r, 'publish_date'),
          pic_cw: L.picName(r.pic_copywriter as string | null),
          pic_cr: L.picName(r.pic_creative as string | null),
          pic_ds: L.picName(r.pic_distribution as string | null),
          pic_ad: L.picName(r.pic_ads as string | null),
          drive: v(r, 'asset_url'),
          post: v(r, 'post_url'),
          ads: v(r, 'ads_code'),
          caption: v(r, 'caption'),
          hashtags: v(r, 'hashtags'),
          hook: v(r, 'visual_hook'),
          fyp: ya(r.potensi_fyp),
          dibuat: tglJam(r.created_at),
          pillar: PILLAR_LABEL[r.pillar as keyof typeof PILLAR_LABEL] ?? '',
        })),
      };

    case 'request':
      return {
        name: m.sheet,
        columns: [
          { header: 'Judul', key: 'title', width: 44 },
          { header: 'Project', key: 'project', width: 20 },
          { header: 'Akun', key: 'akun', width: 20 },
          { header: 'Tanggal Diminta', key: 'diminta', width: 16 },
          { header: 'Pengaju', key: 'pengaju', width: 22 },
          { header: 'Status', key: 'status', width: 14 },
          { header: 'Catatan', key: 'note', width: 44 },
          { header: 'Dibuat', key: 'dibuat', width: 17 },
        ],
        rows: rows.map((r) => ({
          title: v(r, 'title'),
          project: L.projName(r.project_id as string | null),
          akun: L.accHandle(r.account_id as string | null),
          diminta: v(r, 'requested_date'),
          pengaju: v(r, 'requester_name'),
          status: v(r, 'status'),
          note: v(r, 'note'),
          dibuat: tglJam(r.created_at),
        })),
      };

    case 'lembur': {
      /**
       * Satu KOLOM per project, isinya centang.
       *
       * Kolom "Project" yang berisi nama-nama dipisah koma tetap ada karena
       * enak dibaca, TAPI tidak bisa disaring: penyaring Excel menganggap
       * tiap gabungan sebagai satu nilai berbeda, jadi daftarnya penuh
       * kombinasi seperti "Beautiful Pain, Bisikan Desa Gringsing, ..." dan
       * mencari satu project jadi mustahil.
       *
       * Dengan satu kolom per project, penyaringnya cuma punya dua nilai
       * (centang atau kosong) dan barisnya tetap SATU per pengajuan — jadi
       * jam lembur tidak pernah terhitung dobel, beda dengan kalau tiap
       * project dipecah jadi baris sendiri.
       *
       * Kolomnya hanya dibuat untuk project yang BENAR-BENAR muncul di data
       * yang diekspor, bukan seluruh 38 project aktif. Kalau ekspornya sudah
       * disaring ke satu project, kolomnya pun cuma satu.
       */
      const idProject: string[] = [];
      for (const r of rows) {
        const larik = Array.isArray(r.project_ids) ? (r.project_ids as string[]) : [];
        const ids = larik.length ? larik : (r.project_id ? [r.project_id as string] : []);
        for (let i = 0; i < ids.length; i++) {
          if (ids[i] && idProject.indexOf(ids[i]) === -1) idProject.push(ids[i]);
        }
      }
      // Diurutkan menurut nama supaya letak kolomnya tidak berubah-ubah
      // tiap kali ekspor, dan gampang dicari dari kiri ke kanan.
      const kolomProject = idProject
        .map((id) => ({ id, nama: L.projName(id) }))
        .filter((p) => !!p.nama)
        .sort((a, b) => a.nama.localeCompare(b.nama));

      const punyaProject = (r: Record<string, unknown>, id: string): boolean => {
        const larik = Array.isArray(r.project_ids) ? (r.project_ids as string[]) : [];
        const ids = larik.length ? larik : (r.project_id ? [r.project_id as string] : []);
        return ids.indexOf(id) !== -1;
      };

      return {
        name: m.sheet,
        columns: [
          // Tiga kolom penjawab "kapan, siapa, berapa jam" ditaruh paling
          // kiri, lalu LANGSUNG kolom centang per project.
          //
          // Sempat ditaruh di paling kanan, dan itu keliru: kolom Uraian
          // selebar 52 membuatnya baru kelihatan setelah menggulir jauh,
          // sampai dikira kolomnya tidak ada.
          { header: 'Tanggal Kerja', key: 'tanggal', width: 15 },
          { header: 'Pengaju', key: 'pengaju', width: 22 },
          { header: 'Durasi (jam)', key: 'durasi', width: 12 },
          ...kolomProject.map((p) => ({
            header: p.nama,
            key: `pj_${p.id}`,
            width: Math.min(24, Math.max(11, p.nama.length + 2)),
          })),
          { header: 'Mulai', key: 'mulai', width: 10 },
          { header: 'Selesai', key: 'selesai', width: 10 },
          { header: 'Blok Jam', key: 'blok', width: 34 },
          { header: 'Uraian', key: 'uraian', width: 52 },
          { header: 'Link Hasil', key: 'link', width: 40 },
          { header: 'Status', key: 'status', width: 13 },
          { header: 'Penyetuju', key: 'approver', width: 22 },
          { header: 'Diputus', key: 'diputus', width: 17 },
          { header: 'Alasan Ditolak', key: 'alasan', width: 30 },
          // Ringkasan nama project dipisah koma. Enak dibaca dan berguna
          // kalau dicetak, TAPI tidak bisa disaring — makanya ditaruh
          // paling belakang supaya tidak tertukar dengan kolom centang.
          { header: 'Semua Project (ringkasan)', key: 'project', width: 44 },
        ],
        rows: rows.map((r) => ({
          ...kolomProject.reduce(
            (acc, p) => { acc[`pj_${p.id}`] = punyaProject(r, p.id) ? '✓' : ''; return acc; },
            {} as Record<string, string>,
          ),
          tanggal: v(r, 'work_date'),
          // SELURUH project, bukan cuma yang pertama. Kolom `project_id`
          // hanya menyimpan pilihan pertama; yang benar ada di `project_ids`.
          // 160 dari 259 lembur mencantumkan lebih dari satu project —
          // terbanyak 12 — dan selama ini yang terekspor cuma satu.
          project: namaProjectLembur(r, L.projName),
          pengaju: v(r, 'requester_name'),
          // Mulai/Selesai adalah SELUBUNG terluar. Untuk pengajuan berblok,
          // kolom "Blok Jam" di sebelahnya yang menyimpan jam sebenarnya.
          mulai: v(r, 'start_time'),
          selesai: v(r, 'end_time'),
          blok: sesiLembur(r as unknown as OvertimeRequest).length > 1
            ? ringkasBlokJam(r as unknown as OvertimeRequest)
            : '',
          // Angka, bukan teks "3j" — supaya bisa dijumlah sendiri di Excel.
          durasi: jamLemburAngka(menitLemburBaris(r)),
          uraian: v(r, 'description'),
          // Satu tautan per baris di dalam selnya. Sel Excel sudah melipat
          // teks bertingkat, jadi tiga tautan tetap terbaca utuh.
          link: tautanLembur(r.work_links),
          status: v(r, 'status'),
          approver: v(r, 'approver_name'),
          diputus: tglJam(r.decided_at),
          alasan: v(r, 'reject_reason'),
        })),
      };
    }

    case 'budget':
      return {
        name: m.sheet,
        /**
         * Dua kolom tanggal, dan keduanya memang perlu.
         *
         * "Tanggal Pengajuan" = kapan uangnya BENAR-BENAR diminta. Boleh
         * dimundurkan, karena pengajuan sering lewat WhatsApp dulu dan baru
         * ditulis di Alpha besok harinya. Ini yang dipakai menyaring rentang,
         * dan ini yang harus dipakai kalau angkanya direkap per bulan.
         *
         * "Dicatat di Alpha" = jejak sistem, tidak bisa diubah siapa pun.
         * Dipertahankan supaya selisih antara "diminta" dan "dicatat" masih
         * bisa ditelusuri waktu ada pertanyaan di kemudian hari.
         */
        columns: [
          { header: 'Tanggal Pengajuan', key: 'tanggal', width: 17 },
          { header: 'Judul', key: 'title', width: 36 },
          { header: 'Project', key: 'project', width: 20 },
          { header: 'Kategori', key: 'kategori', width: 18 },
          { header: 'Nominal', key: 'amount', width: 16 },
          { header: 'Urgensi', key: 'urgensi', width: 12 },
          { header: 'Status', key: 'status', width: 14 },
          { header: 'Pengaju', key: 'pengaju', width: 20 },
          { header: 'Penyetuju', key: 'approver', width: 20 },
          { header: 'Disetujui', key: 'approved', width: 17 },
          { header: 'Pembayar', key: 'payer', width: 20 },
          { header: 'Dibayar', key: 'paid', width: 17 },
          { header: 'Alasan Ditolak', key: 'alasan', width: 28 },
          { header: 'Uraian', key: 'desc', width: 44 },
          { header: 'Dicatat di Alpha', key: 'dibuat', width: 17 },
        ],
        rows: rows.map((r) => ({
          // Sudah berbentuk 'YYYY-MM-DD' dari database (kolom DATE), jadi
          // tidak perlu dipotong seperti timestamp.
          tanggal: v(r, 'tanggal_pengajuan'),
          title: v(r, 'title'),
          project: L.projName(r.project_id as string | null),
          kategori: v(r, 'category'),
          // Sengaja dibiarkan angka, bukan teks "Rp ..." — supaya bisa dijumlah di Excel.
          amount: typeof r.amount === 'number' ? r.amount : Number(r.amount ?? 0),
          urgensi: v(r, 'urgency'),
          status: v(r, 'status'),
          pengaju: v(r, 'requester_name'),
          approver: v(r, 'approver_name'),
          approved: tglJam(r.approved_at),
          payer: v(r, 'payer_name'),
          paid: tglJam(r.paid_at),
          alasan: v(r, 'reject_reason'),
          desc: v(r, 'description'),
          dibuat: tglJam(r.created_at),
        })),
      };

    case 'sebaran':
      return {
        name: m.sheet,
        columns: [
          { header: 'Tanggal', key: 'tanggal', width: 15 },
          { header: 'Project', key: 'project', width: 20 },
          { header: 'Platform', key: 'platform', width: 14 },
          { header: 'Kategori Konten', key: 'kategori', width: 20 },
          { header: 'Nama Grup', key: 'grup', width: 46 },
          { header: 'Jumlah Grup', key: 'jml', width: 13 },
          { header: 'Link Konten', key: 'url', width: 38 },
          { header: 'Pelapor', key: 'pelapor', width: 20 },
          { header: 'Catatan', key: 'note', width: 36 },
        ],
        rows: rows.map((r) => ({
          tanggal: tgl(r.created_at),
          project: L.projName(r.project_id as string | null),
          platform: v(r, 'platform'),
          kategori: v(r, 'content_category'),
          grup: v(r, 'group_names'),
          jml: typeof r.group_count === 'number' ? r.group_count : Number(r.group_count ?? 0),
          url: v(r, 'content_url'),
          pelapor: v(r, 'reporter_name'),
          note: v(r, 'note'),
        })),
      };

    case 'komplain':
      return {
        name: m.sheet,
        columns: [
          { header: 'Judul', key: 'title', width: 40 },
          { header: 'Kategori', key: 'kategori', width: 18 },
          { header: 'Status', key: 'status', width: 14 },
          { header: 'Pelapor', key: 'pelapor', width: 22 },
          { header: 'Penangan', key: 'handler', width: 22 },
          { header: 'Detail', key: 'detail', width: 52 },
          { header: 'Dibuat', key: 'dibuat', width: 17 },
          { header: 'Selesai', key: 'selesai', width: 17 },
        ],
        rows: rows.map((r) => ({
          title: v(r, 'title'),
          kategori: v(r, 'category'),
          status: v(r, 'status'),
          pelapor: v(r, 'reporter_name'),
          handler: v(r, 'handler_name'),
          detail: v(r, 'detail'),
          dibuat: tglJam(r.created_at),
          selesai: tglJam(r.resolved_at),
        })),
      };

    case 'recap':
      return {
        name: m.sheet,
        columns: [
          { header: 'Judul', key: 'title', width: 40 },
          { header: 'Project', key: 'project', width: 20 },
          { header: 'Periode', key: 'periode', width: 18 },
          { header: 'Nama Berkas', key: 'file', width: 34 },
          { header: 'Ukuran (KB)', key: 'size', width: 13 },
          { header: 'Link', key: 'link', width: 38 },
          { header: 'Diunggah oleh', key: 'oleh', width: 22 },
          { header: 'Catatan', key: 'note', width: 40 },
          { header: 'Dibuat', key: 'dibuat', width: 17 },
        ],
        rows: rows.map((r) => ({
          title: v(r, 'title'),
          project: L.projName(r.project_id as string | null),
          periode: v(r, 'period'),
          file: v(r, 'file_name'),
          size: typeof r.file_size === 'number' ? Math.round(r.file_size / 1024) : '',
          link: v(r, 'link_url'),
          oleh: v(r, 'uploader_name'),
          note: v(r, 'note'),
          dibuat: tglJam(r.created_at),
        })),
      };

    case 'akun':
      return {
        name: m.sheet,
        columns: [
          { header: 'Handle', key: 'handle', width: 26 },
          { header: 'Label', key: 'label', width: 22 },
          { header: 'Project', key: 'project', width: 22 },
          { header: 'Aktif', key: 'aktif', width: 10 },
          { header: 'Dibuat', key: 'dibuat', width: 17 },
        ],
        rows: rows.map((r) => ({
          handle: v(r, 'handle'),
          label: v(r, 'label'),
          project: L.projName(r.project_id as string | null),
          aktif: ya(r.is_active),
          dibuat: tglJam(r.created_at),
        })),
      };

    case 'anggota':
    default:
      return {
        name: m.sheet,
        columns: [
          { header: 'Nama', key: 'nama', width: 26 },
          { header: 'Tim', key: 'tim', width: 16 },
          { header: 'Aktif', key: 'aktif', width: 10 },
          { header: 'Dibuat', key: 'dibuat', width: 17 },
        ],
        rows: rows.map((r) => ({
          nama: v(r, 'name'),
          // Label manusiawi, bukan kode enum — 'Head of Operational', bukan 'ho'.
          tim: TEAM_LABEL[r.team as Team] ?? v(r, 'team'),
          aktif: ya(r.is_active),
          dibuat: tglJam(r.created_at),
        })),
      };
  }
}
