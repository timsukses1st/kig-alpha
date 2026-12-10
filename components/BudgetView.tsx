'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { boleh, initials, TUGAS, type BudgetRequest, type Profile, type Project } from '@/lib/types';

interface Props {
  profile: Profile | null;
  projects: Project[];
  projectFilter: string;
}

/**
 * Perluasan lokal untuk kolom `tanggal_pengajuan` (migration
 * `budget_tanggal_pengajuan`, 26 Okt 2026).
 *
 * Ditaruh di sini, bukan langsung di `BudgetRequest` pada lib/types.ts, supaya
 * perubahan ini tidak memaksa deploy berkas yang dipakai belasan layar lain.
 * PR berikutnya: pindahkan field ini ke lib/types.ts lalu hapus alias ini —
 * selama masih di sini, layar lain yang membaca budget tidak melihat kolomnya.
 */
type BudgetBaris = BudgetRequest & { tanggal_pengajuan: string };

const CATEGORIES = [
  { key: 'ads', label: 'Ads' },
  { key: 'boosting', label: 'Boosting' },
  { key: 'langganan', label: 'Langganan Tools' },
  { key: 'buzzer', label: 'Buzzer' },
  { key: 'clipper', label: 'Clipper' },
  { key: 'homeless', label: 'Homeless (media paid)' },
  { key: 'kol', label: 'KOL' },
  { key: 'lainnya', label: 'Lainnya' },
];
const catLabel = (k: string) => CATEGORIES.find((c) => c.key === k)?.label || k;

const STATUS_META: Record<string, { label: string; color: string }> = {
  diajukan: { label: 'Diajukan', color: 'var(--st-review)' },
  disetujui: { label: 'Disetujui (ke Finance)', color: 'var(--amber)' },
  dibayar: { label: 'Dibayar', color: 'var(--green)' },
  ditolak: { label: 'Ditolak', color: 'var(--red)' },
};

const MAX_MB = 10;
const rupiah = (n: number) => 'Rp' + (n || 0).toLocaleString('id-ID');

/**
 * Tanggal hari ini menurut jam LOKAL (WIB), bukan UTC.
 * toISOString() memakai UTC — antara 00.00 dan 07.00 WIB dia masih menunjuk
 * tanggal kemarin, sehingga tanggal bawaan pengajuan meleset sehari.
 */
function hariIniLokal(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export default function BudgetView({ profile, projects, projectFilter }: Props) {
  const [rows, setRows] = useState<BudgetBaris[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | 'diajukan' | 'disetujui' | 'dibayar' | 'ditolak'>('all');
  // Periode sengaja mulai dari 'all' supaya pengajuan lama tidak mendadak
  // hilang dari layar orang yang baru membuka menu ini.
  const [periode, setPeriode] = useState<'bulan' | '30hari' | '3bulan' | 'all'>('all');
  const [dari, setDari] = useState('');
  const [sampai, setSampai] = useState('');
  const [open, setOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    title: '', category: 'ads', amount: '', description: '',
    urgency: 'normal', project_id: '', tanggal: hariIniLokal(),
  });
  const [file, setFile] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [detail, setDetail] = useState<BudgetBaris | null>(null);
  const [reqProofUrl, setReqProofUrl] = useState<string | null>(null);
  const [payProofUrl, setPayProofUrl] = useState<string | null>(null);

  // --- notifikasi & konfirmasi in-app (window.alert/prompt diblokir di browser) ---
  const [toast, setToast] = useState('');
  const [rejectFor, setRejectFor] = useState<BudgetBaris | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [confirmDel, setConfirmDel] = useState<BudgetBaris | null>(null);
  /** Pengajuan yang sedang dikonfirmasi untuk ditarik kembali ke Diajukan. */
  const [balikFor, setBalikFor] = useState<BudgetBaris | null>(null);
  const [actBusy, setActBusy] = useState(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashToast = (msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 3200);
  };
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  // Dua-duanya sekarang satu pertanyaan ke matriks: policy budget_update
  // memakai boleh('budget_putuskan'), jadi layar harus bertanya hal yang sama.
  const bisaPutuskan = boleh(profile, TUGAS.budgetPutuskan);
  const isPM = bisaPutuskan;
  const isFinance = bisaPutuskan;
  /**
   * Sejak notulen 14 Agustus, anggota berperan `tim` TIDAK lagi mengajukan
   * budget sendiri — pengajuan naik lewat lead atau manager masing-masing.
   * Yang lama tetap bisa mereka lihat dan sunting selama statusnya Diajukan.
   */
  const canRequest = boleh(profile, TUGAS.budgetAjukan);

  /**
   * Boleh menarik ACC yang salah kembali ke Diajukan.
   *
   * Cerminan trigger `jaga_kolom_keputusan_budget` di database, yang menuliskan
   * syaratnya persis begini: hanya superadmin, dan HANYA dari status
   * `disetujui`. Yang sudah `dibayar` tidak boleh — uangnya sudah keluar, dan
   * membalik statusnya membuat catatan Alpha bercerita hal yang tidak terjadi.
   * Yang `ditolak` juga tidak: itu bukan kasus salah ACC.
   *
   * Sengaja TIDAK memakai matriks Izin Peran: aturannya dikunci di database,
   * jadi centang apa pun di Kelola Akses tidak akan mengubahnya — dan tombol
   * yang muncul tanpa bisa dipakai lebih buruk daripada tombol yang tidak ada.
   */
  const bisaBalikkan = (b: BudgetBaris) =>
    profile?.role === 'superadmin' && b.status === 'disetujui';

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    // Diurutkan menurut tanggal pengajuan, bukan created_at. Sejak tanggalnya
    // bisa dimundurkan, created_at tidak lagi mewakili urutan kejadian: catatan
    // yang baru diketik hari ini untuk kejadian minggu lalu akan nangkring di
    // paling atas padahal bukan yang terbaru. created_at tetap dipakai sebagai
    // pemisah kalau tanggalnya sama persis.
    let q = supabase.from('budget_requests').select('*')
      .order('tanggal_pengajuan', { ascending: false })
      .order('created_at', { ascending: false });
    if (projectFilter !== 'all') q = q.eq('project_id', projectFilter);
    const { data, error: errRows } = await q;
    // `data || []` sengaja tidak dipakai: PostgREST mengembalikan data: null
    // saat gagal dan data: [] saat memang kosong. Menyamakan keduanya membuat
    // kegagalan sesaat terbaca sebagai "belum ada pengajuan", dan layar
    // terlihat bersih padahal datanya ada.
    if (!errRows && data) setRows(data as BudgetBaris[]);
    if (!silent) setLoading(false);
  }, [projectFilter]);

  useEffect(() => { load(); }, [load]);

  // --- REALTIME: dengarkan perubahan budget_requests dari user lain ---
  // Pakai ref supaya channel tidak di-subscribe ulang tiap kali projectFilter ganti.
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; }, [load]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const segarkan = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { loadRef.current(true); }, 250);
    };
    const ch = supabase
      .channel('budget-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'budget_requests' }, segarkan)
      .subscribe();
    return () => { if (timer) clearTimeout(timer); supabase.removeChannel(ch); };
  }, []);

  // Kalau modal detail sedang terbuka, ikut segarkan isinya saat data berubah.
  useEffect(() => {
    setDetail((cur) => (cur ? rows.find((r) => r.id === cur.id) || cur : cur));
  }, [rows]);

  /**
   * Project bawaan untuk pengajuan baru.
   *
   * Urutannya: project yang sedang disaring di sidebar → project bernama
   * "Umum" kalau ada → project pertama. Sejak project wajib diisi (10 Des
   * 2026), "Umum" sengaja didahulukan karena itu tempat yang benar untuk
   * pengeluaran yang bukan milik project manapun — tanpa itu orang akan asal
   * memilih project teratas dan rekap per project jadi kotor.
   */
  const projectBawaan = () => {
    if (projectFilter !== 'all') return projectFilter;
    const umum = projects.filter((p) => p.name.toLowerCase() === 'umum')[0];
    if (umum) return umum.id;
    return projects[0]?.id || '';
  };

  const openModal = () => {
    setEditId(null);
    setForm({
      title: '', category: 'ads', amount: '', description: '', urgency: 'normal',
      project_id: projectBawaan(),
      tanggal: hariIniLokal(),
    });
    setFile(null);
    setError('');
    setOpen(true);
  };

  const openEdit = (b: BudgetBaris) => {
    setEditId(b.id);
    setForm({
      title: b.title,
      category: b.category,
      amount: String(b.amount || ''),
      description: b.description || '',
      urgency: b.urgency || 'normal',
      project_id: b.project_id || '',
      tanggal: (b.tanggal_pengajuan || '').slice(0, 10) || hariIniLokal(),
    });
    setFile(null);
    setError('');
    setDetail(null);
    setOpen(true);
  };

  const canEdit = (b: BudgetBaris) =>
    b.status === 'diajukan' && (b.requester_id === profile?.id || profile?.role === 'superadmin');

  // Cerminan persis policy RLS "budget_delete" di database: superadmin saja.
  // Kalau tombolnya ditampilkan lebih longgar dari policy, user akan menekan
  // tombol yang "berhasil" tapi tidak menghapus apa pun.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const bolehHapus = (_b: BudgetBaris) => boleh(profile, TUGAS.budgetHapus);

  const doDelete = async () => {
    const b = confirmDel;
    if (!b) return;
    setActBusy(true);

    // Bersihkan bukti di storage dulu supaya tidak jadi sampah yang tetap kena kuota.
    const berkas = [b.request_proof_path, b.payment_proof_path].filter(Boolean) as string[];
    if (berkas.length) await supabase.storage.from('budget').remove(berkas);

    // .select() dipakai supaya kita tahu baris benar-benar terhapus. Tanpa ini,
    // RLS yang menolak akan menghapus 0 baris TANPA error — tombol terlihat sukses.
    const { data, error: err } = await supabase
      .from('budget_requests').delete().eq('id', b.id).select('id');
    setActBusy(false);

    if (err) { setConfirmDel(null); flashToast('Gagal menghapus: ' + err.message); return; }
    if (!data || data.length === 0) {
      setConfirmDel(null);
      flashToast('Tidak ada data yang terhapus — wewenang akunmu tidak mencukupi untuk pengajuan ini.');
      load(true);
      return;
    }

    setConfirmDel(null); setDetail(null);
    flashToast('Pengajuan dihapus.');
    load(true);
  };

  /**
   * Menarik ACC yang salah kembali ke status Diajukan.
   *
   * Yang dikirim HANYA `status`. Nama penyetuju, waktu ACC, dan alasan tolak
   * dibersihkan oleh trigger di database — kalau layar yang membersihkannya,
   * satu jalur update yang lupa ikut membersihkan akan menyisakan baris
   * "Diajukan" yang masih menyimpan nama penyetuju.
   */
  const doBalik = async () => {
    const b = balikFor;
    if (!b) return;
    setActBusy(true);
    const { data, error: err } = await supabase
      .from('budget_requests').update({ status: 'diajukan' }).eq('id', b.id).select('id');
    setActBusy(false);
    setBalikFor(null);
    if (err) {
      // Pesan dari trigger sudah berbahasa manusia ("Hanya superadmin yang
      // boleh…"), jadi ditampilkan apa adanya, bukan diganti kalimat umum.
      flashToast(err.message);
      return;
    }
    if (!data || data.length === 0) {
      flashToast('Tidak ada yang berubah — wewenang akunmu tidak mencukupi untuk pengajuan ini.');
      load(true);
      return;
    }
    setDetail(null);
    flashToast('Pengajuan dikembalikan ke Diajukan — ACC sebelumnya dibatalkan.');
    load(true);
  };

  const uploadProof = async (f: File, prefix: string): Promise<{ path: string; name: string } | null> => {
    const safe = f.name.replace(/[^\w.\-]+/g, '_');
    const path = `${prefix}/${Date.now()}_${safe}`;
    const up = await supabase.storage.from('budget').upload(path, f);
    if (up.error) return null;
    return { path, name: f.name };
  };

  const submit = async () => {
    if (!profile) return;
    if (!form.title.trim()) { setError('Judul wajib diisi.'); return; }
    /**
     * Project wajib diisi sejak 10 Des 2026.
     *
     * Alasannya bukan kerapian, tapi kebocoran antar unit bisnis. Aturan
     * `can_see_project()` di database punya cabang "kalau project-nya kosong,
     * siapa pun boleh lihat" — jadi pengajuan tanpa project terlihat oleh
     * SEMUA unit. Saat diperiksa ada 29 pengajuan budget seperti itu;
     * semuanya sudah dipindah ke project "Umum".
     */
    if (!form.project_id) {
      setError('Pilih project dulu. Kalau memang bukan pengeluaran project manapun, pilih "Umum".');
      return;
    }
    const amount = parseInt(form.amount.replace(/\D/g, ''), 10) || 0;
    if (amount <= 0) { setError('Jumlah harus lebih dari 0.'); return; }
    if (!form.tanggal) { setError('Tanggal pengajuan wajib diisi.'); return; }
    // Cerminan trigger `jaga_tanggal_budget` di database. Ada di dua tempat
    // DENGAN SENGAJA: database yang menolak (itu yang mengikat), layar yang
    // memberi tahu lebih dulu supaya orang tidak menekan Ajukan lalu menerima
    // pesan mentah dari Postgres. Kalau salah satunya diubah, ubah dua-duanya.
    if (form.tanggal > hariIniLokal()) {
      setError('Tanggal pengajuan tidak boleh melewati hari ini. Mundur boleh, maju tidak.');
      return;
    }
    if (file && file.size > MAX_MB * 1024 * 1024) { setError(`Bukti maksimal ${MAX_MB} MB.`); return; }
    setBusy(true); setError('');

    let proof: { path: string; name: string } | null = null;
    if (file) {
      proof = await uploadProof(file, 'request');
      if (!proof) { setBusy(false); setError('Gagal mengunggah bukti.'); return; }
    }

    if (editId) {
      // update — hanya field yang boleh diubah; bukti hanya diganti kalau upload baru
      const patch: Record<string, unknown> = {
        project_id: form.project_id,
        category: form.category,
        title: form.title.trim(),
        description: form.description.trim() || null,
        amount,
        urgency: form.urgency,
        tanggal_pengajuan: form.tanggal,
      };
      if (proof) { patch.request_proof_path = proof.path; patch.request_proof_name = proof.name; }
      const { data, error: err } = await supabase
        .from('budget_requests').update(patch).eq('id', editId).select('id');
      setBusy(false);
      if (err) { setError(err.message); return; }
      if (!data || data.length === 0) {
        setError('Tidak ada yang tersimpan — pengajuan ini sudah tidak berstatus Diajukan, atau bukan milikmu.');
        return;
      }
      setOpen(false);
      flashToast('Perubahan pengajuan tersimpan.');
      load(true);
      return;
    }

    const { error: err } = await supabase.from('budget_requests').insert({
      project_id: form.project_id,
      category: form.category,
      title: form.title.trim(),
      description: form.description.trim() || null,
      amount,
      urgency: form.urgency,
      tanggal_pengajuan: form.tanggal,
      request_proof_path: proof?.path || null,
      request_proof_name: proof?.name || null,
      requester_id: profile.id,
      requester_name: profile.full_name || profile.email,
    });
    setBusy(false);
    if (err) { setError(err.message); return; }
    setOpen(false);
    flashToast('Pengajuan budget terkirim.');
    load(true);
  };

  const approve = async (b: BudgetBaris) => {
    if (!profile) return;
    setActBusy(true);
    const { error: err } = await supabase.from('budget_requests').update({
      status: 'disetujui', approver_id: profile.id,
      approver_name: profile.full_name || profile.email, approved_at: new Date().toISOString(),
    }).eq('id', b.id);
    setActBusy(false);
    if (err) { flashToast('Gagal menyetujui — hanya PM yang boleh ACC.'); return; }
    setDetail(null);
    flashToast('Pengajuan disetujui, diteruskan ke Finance.');
    load(true);
  };

  const doReject = async () => {
    const b = rejectFor;
    if (!b || !profile) return;
    setActBusy(true);
    const { error: err } = await supabase.from('budget_requests').update({
      status: 'ditolak', approver_id: profile.id,
      approver_name: profile.full_name || profile.email,
      reject_reason: rejectReason.trim() || null,
    }).eq('id', b.id);
    setActBusy(false);
    if (err) { flashToast('Gagal menolak pengajuan.'); return; }
    setRejectFor(null); setRejectReason(''); setDetail(null);
    flashToast('Pengajuan ditolak.');
    load(true);
  };

  const markPaid = async (b: BudgetBaris, f: File | null) => {
    if (!profile) return;
    let proof: { path: string; name: string } | null = null;
    if (f) {
      if (f.size > MAX_MB * 1024 * 1024) { flashToast(`Bukti maksimal ${MAX_MB} MB.`); return; }
      setActBusy(true);
      proof = await uploadProof(f, 'payment');
      if (!proof) { setActBusy(false); flashToast('Gagal mengunggah bukti pembayaran.'); return; }
    }
    setActBusy(true);
    const { error: err } = await supabase.from('budget_requests').update({
      status: 'dibayar', payer_id: profile.id,
      payer_name: profile.full_name || profile.email, paid_at: new Date().toISOString(),
      payment_proof_path: proof?.path || null, payment_proof_name: proof?.name || null,
    }).eq('id', b.id);
    setActBusy(false);
    if (err) { flashToast('Gagal menandai dibayar — hanya Finance.'); return; }
    setDetail(null);
    flashToast('Ditandai sudah dibayar.');
    load(true);
  };

  const signed = async (path: string | null): Promise<string | null> => {
    if (!path) return null;
    const { data } = await supabase.storage.from('budget').createSignedUrl(path, 300);
    return data?.signedUrl || null;
  };

  const openDetail = async (b: BudgetBaris) => {
    setDetail(b);
    setReqProofUrl(null);
    setPayProofUrl(null);
    setReqProofUrl(await signed(b.request_proof_path));
    setPayProofUrl(await signed(b.payment_proof_path));
  };

  const isImage = (name: string | null) => !!name && /\.(png|jpe?g|webp|gif)$/i.test(name);

  /**
   * Penyaring periode.
   * Kalau tanggal khusus diisi (salah satu saja boleh), dia menang atas pilihan
   * chip — jadi tidak ada dua aturan yang saling bertabrakan diam-diam.
   */
  const ymd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  /**
   * Menerima tanggal berbentuk 'YYYY-MM-DD' dan membandingkannya sebagai TEKS.
   *
   * Sebelumnya fungsi ini membaca created_at lalu memakai new Date(). Untuk
   * kolom tanggal murni itu berbahaya: new Date('2026-10-26') ditafsirkan
   * sebagai tengah malam UTC, lalu dibaca lagi dengan getDate() yang memakai
   * jam lokal — di zona negatif hasilnya mundur sehari. Perbandingan teks
   * tidak punya masalah itu, dan untuk format YYYY-MM-DD urutannya tetap benar.
   */
  const dalamPeriode = useCallback((tgl: string) => {
    const k = (tgl || '').slice(0, 10);
    if (!k) return false;
    if (dari || sampai) {
      if (dari && k < dari) return false;
      if (sampai && k > sampai) return false;
      return true;
    }
    if (periode === 'all') return true;
    if (periode === 'bulan') return k.slice(0, 7) === hariIniLokal().slice(0, 7);
    const batas = new Date();
    batas.setDate(batas.getDate() - (periode === '30hari' ? 30 : 90));
    return k >= ymd(batas);
  }, [periode, dari, sampai]);

  // KPI dan tabel dua-duanya dihitung dari `scoped`. Kalau KPI memakai `rows`
  // penuh sementara tabelnya tersaring, angkanya tidak akan cocok dengan isi
  // layar dan orang akan mengira rekapnya salah.
  //
  // Disaring menurut tanggal_pengajuan, BUKAN created_at. Kalau tetap memakai
  // created_at, pengajuan 31 Oktober yang baru dicatat 1 November akan jatuh
  // ke rekap November — persis masalah yang bikin kolom ini ditambahkan.
  const scoped = useMemo(() => rows.filter((r) => dalamPeriode(r.tanggal_pengajuan)), [rows, dalamPeriode]);
  const filtered = useMemo(() => scoped.filter((r) => filter === 'all' || r.status === filter), [scoped, filter]);
  const projName = (id: string | null) => projects.find((p) => p.id === id)?.name || '—';

  const stats = useMemo(() => {
    const sum = (s: string) => scoped.filter((r) => r.status === s).reduce((a, r) => a + (r.amount || 0), 0);
    return {
      diajukan: sum('diajukan'), disetujui: sum('disetujui'), dibayar: sum('dibayar'),
      countDiajukan: scoped.filter((r) => r.status === 'diajukan').length,
    };
  }, [scoped]);

  /**
   * Tanggal + jam. Kolom created_at/approved_at/paid_at memang menyimpan jam;
   * sebelumnya jamnya dibuang saat ditampilkan. Untuk pengajuan uang, jam itu
   * penting — dua pengajuan di hari yang sama jadi bisa dibedakan urutannya.
   */
  const fmt = (iso: string) => {
    const d = new Date(iso);
    return (
      d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) +
      ' · ' +
      d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
    );
  };

  /** Tanggal murni tanpa jam. 'T00:00:00' ditempelkan supaya dibaca sebagai
   *  tengah malam LOKAL, bukan UTC. */
  const fmtTgl = (d: string) =>
    new Date((d || '').slice(0, 10) + 'T00:00:00')
      .toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });

  /** Dicatat di hari yang berbeda dari tanggal pengajuannya. Dipakai untuk
   *  menandai baris yang sengaja dimundurkan, supaya selisihnya tidak
   *  tersembunyi dari yang menyetujui. */
  const dicatatBeda = (b: BudgetBaris) => {
    const tglCatat = ymd(new Date(b.created_at));
    const tglAjukan = (b.tanggal_pengajuan || '').slice(0, 10);
    return !!tglAjukan && tglCatat !== tglAjukan;
  };

  /* ------------------------------------------------------------------ *
   * Pengelompokan baris
   *
   * Per 26 Okt 2026 isinya 278 pengajuan menumpuk jadi satu daftar.
   * Dikelompokkan per BULAN saja tidak cukup: datanya cuma membentang dua
   * bulan, jadi Oktober tetap berisi 153 baris. Yang benar-benar memecahnya
   * adalah per PROJECT — 30 project di Oktober, yang terbesar 51 baris.
   * Karena itu dua-duanya disediakan dan pengguna yang memilih.
   * ------------------------------------------------------------------ */

  type ModeKelompok = 'bulan' | 'project' | 'tidak';
  const [kelompok, setKelompok] = useState<ModeKelompok>('bulan');
  /** Kunci grup yang sengaja ditutup/dibuka pengguna. true berarti TERTUTUP. */
  const [grupTutup, setGrupTutup] = useState<Record<string, boolean>>({});

  const labelBulan = (k: string) =>
    new Date(k + '-01T00:00:00').toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });

  interface Grup {
    kunci: string; label: string; items: BudgetBaris[];
    nilai: number; menunggu: number;
  }

  const grup = useMemo<Grup[]>(() => {
    const total = (xs: BudgetBaris[]) => xs.reduce((a, r) => a + (r.amount || 0), 0);
    const tunggu = (xs: BudgetBaris[]) => xs.filter((r) => r.status === 'diajukan').length;
    if (kelompok === 'tidak') {
      return [{ kunci: '__semua__', label: '', items: filtered, nilai: total(filtered), menunggu: tunggu(filtered) }];
    }
    const peta: Record<string, Grup> = {};
    const urut: string[] = [];
    filtered.forEach((b) => {
      const k = kelompok === 'bulan'
        ? (b.tanggal_pengajuan || '').slice(0, 7)
        : (b.project_id || '__tanpa__');
      if (!peta[k]) {
        peta[k] = {
          kunci: k,
          // '(tanpa project)' hanya mungkin muncul untuk baris lama. Sejak
          // 10 Des 2026 kolomnya wajib diisi, jadi baris baru tidak bisa
          // masuk ke sini lagi.
          label: kelompok === 'bulan' ? labelBulan(k) : (b.project_id ? projName(b.project_id) : '(tanpa project)'),
          items: [], nilai: 0, menunggu: 0,
        };
        urut.push(k);
      }
      peta[k].items.push(b);
      peta[k].nilai += b.amount || 0;
      if (b.status === 'diajukan') peta[k].menunggu += 1;
    });
    const out = urut.map((k) => peta[k]);
    if (kelompok === 'bulan') {
      out.sort((a, b) => b.kunci.localeCompare(a.kunci));
    } else {
      // Project yang paling banyak menunggu keputusan naik ke atas. Urutan
      // abjad tidak menolong siapa pun di layar yang gunanya memutuskan.
      out.sort((a, b) => (b.menunggu - a.menunggu) || (b.nilai - a.nilai));
    }
    return out;
  }, [filtered, kelompok, projects]);

  /**
   * Bawaan terbuka/tertutup.
   *
   * Bulan: bulan berjalan terbuka, bulan lama tertutup — sama seperti Lembur.
   * Project: SEMUA tertutup, karena 30 project yang terbuka semua sama saja
   * dengan daftar panjang yang mau dihindari. Baris kepalanya sendiri sudah
   * memuat jumlah, nilai, dan berapa yang menunggu, jadi tanpa dibuka pun
   * pertanyaan "project mana yang perlu diurus" sudah terjawab.
   */
  const grupTerbuka = (k: string) => {
    if (kelompok === 'tidak') return true;
    if (grup.length === 1) return true;
    const disentuh = Object.prototype.hasOwnProperty.call(grupTutup, k);
    if (disentuh) return !grupTutup[k];
    return kelompok === 'bulan' ? k === hariIniLokal().slice(0, 7) : false;
  };

  const setelGrup = (k: string) => {
    const tutupkan = grupTerbuka(k);
    setGrupTutup((s) => {
      // Disalin manual, bukan { ...s }: tsconfig repo bertarget ES5.
      const baru: Record<string, boolean> = {};
      Object.keys(s).forEach((x) => { baru[x] = s[x]; });
      baru[k] = tutupkan;
      return baru;
    });
  };

  const semuaGrup = (tutup: boolean) =>
    setGrupTutup(() => {
      const baru: Record<string, boolean> = {};
      grup.forEach((g) => { baru[g.kunci] = tutup; });
      return baru;
    });

  const gantiKelompok = (m: ModeKelompok) => {
    setKelompok(m);
    // Kunci grup bulan dan project tidak sejenis, jadi ingatan lipatan lama
    // tidak ada artinya di mode baru — dibersihkan supaya bawaannya jelas.
    setGrupTutup({});
  };

  return (
    <>
      <div className="topbar">
        <div style={{ display: 'flex', alignItems: 'baseline' }}>
          <h2>Pengajuan Budget</h2>
          <span className="top-note">
            {scoped.length} pengajuan{scoped.length !== rows.length ? ` dari ${rows.length}` : ''}
          </span>
        </div>
        <div className="top-actions">
          {canRequest && <button className="btn primary" onClick={openModal}>+ Ajukan budget</button>}
        </div>
      </div>

      <div className="content-area">
        <div className="kpi-row">
          <div className="kpi"><div className="kpi-label">Menunggu ACC</div><div className="kpi-value" style={{ color: 'var(--st-review)' }}>{stats.countDiajukan}</div></div>
          <div className="kpi"><div className="kpi-label">Diajukan (Rp)</div><div className="kpi-value" style={{ fontSize: 18 }}>{rupiah(stats.diajukan)}</div></div>
          <div className="kpi"><div className="kpi-label">Disetujui, blm dibayar</div><div className="kpi-value" style={{ fontSize: 18, color: 'var(--amber)' }}>{rupiah(stats.disetujui)}</div></div>
          <div className="kpi"><div className="kpi-label">Sudah dibayar</div><div className="kpi-value" style={{ fontSize: 18, color: 'var(--green)' }}>{rupiah(stats.dibayar)}</div></div>
        </div>

        <div className="team-filter">
          {(['all', 'diajukan', 'disetujui', 'dibayar', 'ditolak'] as const).map((f) => (
            <button key={f} className={`chip-btn ${filter === f ? 'active' : ''}`} onClick={() => setFilter(f)}>
              {f === 'all' ? 'Semua' : STATUS_META[f].label}
            </button>
          ))}
        </div>

        <div className="team-filter" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            {([
              { k: 'all', l: 'Semua waktu' },
              { k: 'bulan', l: 'Bulan ini' },
              { k: '30hari', l: '30 hari' },
              { k: '3bulan', l: '3 bulan' },
            ] as const).map((p) => (
              <button
                key={p.k}
                className={`chip-btn ${!dari && !sampai && periode === p.k ? 'active' : ''}`}
                onClick={() => { setDari(''); setSampai(''); setPeriode(p.k); }}
              >
                {p.l}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="sub" style={{ fontFamily: 'inherit' }}>Tanggal tertentu</span>
            <input type="date" className="cat-filter" value={dari} onChange={(e) => setDari(e.target.value)} />
            <span className="sub">—</span>
            <input type="date" className="cat-filter" value={sampai} onChange={(e) => setSampai(e.target.value)} />
            {(dari || sampai) && (
              <button className="btn act" onClick={() => { setDari(''); setSampai(''); }}>Hapus tanggal</button>
            )}
          </div>
        </div>

        <div className="team-filter" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="sub" style={{ fontFamily: 'inherit' }}>Kelompokkan</span>
            <button className={`chip-btn ${kelompok === 'bulan' ? 'active' : ''}`}
              onClick={() => gantiKelompok('bulan')}>Per bulan</button>
            {/* Mengelompokkan per project tidak ada gunanya kalau pemilih
                project di sidebar sudah menyaring ke satu project — hasilnya
                cuma satu grup berisi segalanya. */}
            {projectFilter === 'all' && (
              <button className={`chip-btn ${kelompok === 'project' ? 'active' : ''}`}
                onClick={() => gantiKelompok('project')}>Per project</button>
            )}
            <button className={`chip-btn ${kelompok === 'tidak' ? 'active' : ''}`}
              onClick={() => gantiKelompok('tidak')}>Satu daftar</button>
          </div>
          {kelompok !== 'tidak' && grup.length > 1 && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <button className="chip-btn" onClick={() => semuaGrup(false)}>Buka semua</button>
              <button className="chip-btn" onClick={() => semuaGrup(true)}>Tutup semua</button>
            </div>
          )}
        </div>

        <div className="table-wrap">
          {loading ? <p className="empty">Memuat…</p> : filtered.length === 0 ? (
            <p className="empty">Belum ada pengajuan pada filter ini.</p>
          ) : (
            <table>
              <thead>
                <tr><th style={{ width: 120 }}>Tanggal</th><th>Pengajuan</th><th>Project</th><th>Kategori</th><th>Jumlah</th><th>Pemohon</th><th>Status</th><th style={{ width: 200 }}></th></tr>
              </thead>
              <tbody>
                {grup.map((g) => {
                  const buka = grupTerbuka(g.kunci);
                  return (
                  <Fragment key={g.kunci}>
                    {kelompok !== 'tidak' && (
                      <tr
                        onClick={() => setelGrup(g.kunci)}
                        style={{ cursor: 'pointer' }}
                        title={buka ? 'Klik untuk melipat' : 'Klik untuk membuka'}
                      >
                        <td colSpan={8} style={{ background: 'var(--raised)', borderTop: '2px solid var(--border-strong)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 10, color: 'var(--text-3)', width: 10, display: 'inline-block' }}>
                              {buka ? '▾' : '▸'}
                            </span>
                            <b style={{ fontSize: 13 }}>{g.label}</b>
                            <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                              {g.items.length} pengajuan · {rupiah(g.nilai)}
                            </span>
                            {g.menunggu > 0 && (
                              <span
                                title={`${g.menunggu} pengajuan masih menunggu ACC`}
                                style={{
                                  fontSize: 10.5, fontWeight: 700, padding: '1px 7px', borderRadius: 20,
                                  background: 'var(--accent-soft)', color: 'var(--st-review)',
                                }}
                              >
                                {g.menunggu} menunggu ACC
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                    {buka && g.items.map((b) => (
                  <tr key={b.id} className="tracker-row" onClick={() => openDetail(b)}>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <b>{fmtTgl(b.tanggal_pengajuan)}</b>
                      {dicatatBeda(b) && (
                        <div
                          className="sub"
                          title={`Pengajuannya bertanggal ${fmtTgl(b.tanggal_pengajuan)}, tapi baru dicatat di Alpha ${fmt(b.created_at)}`}
                          style={{ fontSize: 10.5 }}
                        >
                          dicatat {fmtTgl(b.created_at)}
                        </div>
                      )}
                    </td>
                    <td>
                      <b className="budget-title-link">{b.title}</b>
                      {b.urgency === 'mendesak' && <span className="manual-tag" style={{ color: 'var(--red)', borderColor: 'var(--red)', marginLeft: 6 }}>mendesak</span>}
                      {b.description && <div className="sub" style={{ fontFamily: 'inherit' }}>{b.description.slice(0, 70)}{b.description.length > 70 ? '…' : ''}</div>}
                      {b.reject_reason && <div className="sub" style={{ color: 'var(--red)' }}>Ditolak: {b.reject_reason}</div>}
                    </td>
                    <td>{projName(b.project_id)}</td>
                    <td><span className="link-tag">{catLabel(b.category)}</span></td>
                    <td><b>{rupiah(b.amount)}</b></td>
                    <td>
                      <span className="row-avatar">{initials(b.requester_name)}</span>{b.requester_name}
                    </td>
                    <td>
                      <span className="status-dot" style={{ background: STATUS_META[b.status]?.color }} />
                      {STATUS_META[b.status]?.label || b.status}
                    </td>
                    <td>
                      <div className="recap-actions" onClick={(e) => e.stopPropagation()}>
                        <button className="btn act" onClick={() => openDetail(b)}>Detail</button>
                        {canEdit(b) && (
                          <button className="btn act" onClick={() => openEdit(b)}>✎ Edit</button>
                        )}
                        {b.status === 'diajukan' && isPM && (
                          <>
                            <button className="btn act" style={{ borderColor: 'var(--green)', color: 'var(--green)' }} onClick={() => approve(b)}>ACC</button>
                            <button className="btn act" style={{ borderColor: 'var(--red)', color: 'var(--red)' }} onClick={() => { setRejectReason(''); setRejectFor(b); }}>Tolak</button>
                          </>
                        )}
                        {b.status === 'disetujui' && isFinance && (
                          <label className="btn act" style={{ borderColor: 'var(--green)', color: 'var(--green)', cursor: 'pointer' }}>
                            ✓ Dibayar
                            <input type="file" accept=".pdf,.png,.jpg,.jpeg" style={{ display: 'none' }}
                              onChange={(e) => markPaid(b, e.target.files?.[0] || null)} />
                          </label>
                        )}
                        {bisaBalikkan(b) && (
                          <button
                            className="btn act"
                            style={{ borderColor: 'var(--amber)', color: 'var(--amber)' }}
                            title="Batalkan ACC — kembalikan ke status Diajukan"
                            onClick={() => setBalikFor(b)}
                          >
                            ↺ Batal ACC
                          </button>
                        )}
                        {bolehHapus(b) && (
                          <button className="icon-del" title="Hapus pengajuan" onClick={() => setConfirmDel(b)}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                              <path d="M10 11v6M14 11v6" />
                              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                            </svg>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <p className="cal-legend">
          Alur: <b>Manager ajukan</b> (+ bukti) → <b>PM ACC</b> → <b>Finance tandai dibayar</b> (+ struk). Ikut tembok unit project.
          {profile?.role === 'superadmin' && ' ACC yang keliru bisa ditarik kembali ke Diajukan selama belum dibayar.'}
        </p>
        <p className="cal-legend">
          Kolom <b>Tanggal</b> adalah kapan pengajuannya benar-benar terjadi, bukan kapan diketik di Alpha —
          boleh dimundurkan untuk yang sudah lewat WhatsApp lebih dulu. Baris yang tanggal catatnya berbeda
          diberi keterangan kecil di bawah tanggalnya. Penyaring periode dan seluruh angka ringkasan di atas
          mengikuti kolom ini.
        </p>
        <p className="cal-legend">
          <b>Project wajib diisi.</b> Kalau pengeluarannya bukan milik project manapun, pilih <b>Umum</b>.
          Ini bukan soal kerapian: pengajuan tanpa project terlihat oleh semua unit bisnis, termasuk unit
          yang seharusnya terpisah.
        </p>
        <p className="cal-legend">
          <b>Kelompokkan</b> memecah daftar jadi beberapa bagian yang bisa dilipat. <b>Per bulan</b> membuka
          bulan berjalan saja. <b>Per project</b> menutup semuanya dan menaikkan project yang paling banyak
          menunggu ACC ke atas — jumlah, nilai, dan berapa yang menunggu sudah tertulis di baris kepalanya,
          jadi tidak perlu dibuka untuk tahu mana yang perlu diurus.
        </p>
        {!canRequest && (
          <p className="cal-legend" style={{ color: 'var(--amber)' }}>
            Pengajuan budget dinaikkan lewat lead atau manager timmu — bukan diajukan sendiri.
            Halaman ini tetap bisa kamu pakai untuk memantau statusnya.
          </p>
        )}
      </div>

      {detail && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setDetail(null)}>
          <div className="modal" style={{ maxWidth: 520 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: STATUS_META[detail.status]?.color }} />
                  {catLabel(detail.category)} · {STATUS_META[detail.status]?.label}
                </div>
                <div className="modal-title">{detail.title}</div>
                <div className="modal-sub">{projName(detail.project_id)} · {rupiah(detail.amount)}{detail.urgency === 'mendesak' ? ' · MENDESAK' : ''}</div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setDetail(null)}>✕</button>
            </div>
            <div style={{ padding: '16px 24px' }}>
              {detail.description && <p className="thread-detail">{detail.description}</p>}

              {/* Bukti QR / payment */}
              <div className="budget-detail-label">Bukti pengajuan</div>
              {detail.request_proof_path ? (
                isImage(detail.request_proof_name)
                  ? (reqProofUrl
                      ? <img className="budget-qr" src={reqProofUrl} alt="Bukti pengajuan" />
                      : <div className="notes-empty">Memuat bukti…</div>)
                  : <a className="btn" href={reqProofUrl || '#'} target="_blank" rel="noopener noreferrer">Buka bukti (PDF) ↗</a>
              ) : <div className="notes-empty">Tidak ada bukti dilampirkan.</div>}

              {/* Bukti pembayaran */}
              {detail.status === 'dibayar' && (
                <>
                  <div className="budget-detail-label" style={{ marginTop: 16 }}>Bukti pembayaran</div>
                  {detail.payment_proof_path ? (
                    isImage(detail.payment_proof_name)
                      ? (payProofUrl
                          ? <img className="budget-qr" src={payProofUrl} alt="Bukti pembayaran" />
                          : <div className="notes-empty">Memuat…</div>)
                      : <a className="btn" href={payProofUrl || '#'} target="_blank" rel="noopener noreferrer">Buka struk (PDF) ↗</a>
                  ) : <div className="notes-empty">Tidak ada struk.</div>}
                </>
              )}

              {/* Riwayat */}
              <div className="budget-detail-label" style={{ marginTop: 16 }}>Riwayat</div>
              <div className="budget-trace">
                <div>
                  <b>Diajukan</b> oleh {detail.requester_name} · {fmtTgl(detail.tanggal_pengajuan)}
                </div>
                {dicatatBeda(detail) && (
                  <div className="sub">
                    Dicatat di Alpha {fmt(detail.created_at)} — tanggal pengajuannya dimundurkan.
                  </div>
                )}
                {detail.approver_name && <div><b>{detail.status === 'ditolak' ? 'Ditolak' : 'Disetujui'}</b> oleh {detail.approver_name}{detail.approved_at ? ' · ' + fmt(detail.approved_at) : ''}</div>}
                {detail.reject_reason && <div style={{ color: 'var(--red)' }}>Alasan: {detail.reject_reason}</div>}
                {detail.payer_name && <div><b>Dibayar</b> oleh {detail.payer_name}{detail.paid_at ? ' · ' + fmt(detail.paid_at) : ''}</div>}
              </div>
            </div>
            <div className="modal-foot">
              {canEdit(detail) && (
                <button className="btn" onClick={() => openEdit(detail)}>✎ Edit</button>
              )}
              {bisaBalikkan(detail) && (
                <button className="btn" style={{ borderColor: 'var(--amber)', color: 'var(--amber)' }}
                  onClick={() => setBalikFor(detail)}>↺ Kembalikan ke Diajukan</button>
              )}
              {bolehHapus(detail) && (
                <button className="btn" style={{ borderColor: 'var(--red)', color: 'var(--red)' }}
                  onClick={() => setConfirmDel(detail)}>Hapus</button>
              )}
              {detail.status === 'diajukan' && isPM && (
                <>
                  <button className="btn" style={{ borderColor: 'var(--red)', color: 'var(--red)' }} onClick={() => { setRejectReason(''); setRejectFor(detail); }}>Tolak</button>
                  <button className="btn primary" onClick={() => approve(detail)}>✓ ACC</button>
                </>
              )}
              {detail.status === 'disetujui' && isFinance && (
                <label className="btn primary" style={{ cursor: 'pointer' }}>
                  ✓ Tandai dibayar (pilih struk)
                  <input type="file" accept=".pdf,.png,.jpg,.jpeg" style={{ display: 'none' }}
                    onChange={(e) => markPaid(detail, e.target.files?.[0] || null)} />
                </label>
              )}
              <div className="right">
                <button className="btn" onClick={() => setDetail(null)}>Tutup</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {open && (
        <div className="overlay">
          <div className="modal" style={{ maxWidth: 460 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow"><span className="sq" style={{ background: 'var(--accent)' }} />Budget</div>
                <div className="modal-title">{editId ? 'Edit Pengajuan' : 'Ajukan Budget'}</div>
                <div className="modal-sub">{editId ? 'Perubahan hanya bisa selama status masih Diajukan.' : 'Pengajuan masuk antrian → di-ACC PM → diproses Finance.'}</div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setOpen(false)}>✕</button>
            </div>
            <div style={{ padding: '18px 24px' }}>
              <div className="field">
                <label>Judul / keperluan</label>
                <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="mis. Boosting konten REXONA minggu ini" />
              </div>
              <div className="field-row">
                <div className="field">
                  <label>Tanggal pengajuan</label>
                  <input
                    type="date"
                    value={form.tanggal}
                    max={hariIniLokal()}
                    onChange={(e) => setForm({ ...form, tanggal: e.target.value })}
                  />
                  <div className="hint">
                    {form.tanggal && form.tanggal < hariIniLokal()
                      ? 'Dimundurkan — dicatat sebagai pengajuan tanggal itu'
                      : 'Isi mundur kalau pengajuannya sudah lewat WhatsApp lebih dulu'}
                  </div>
                </div>
                <div className="field">
                  <label>Project</label>
                  {/* Pilihan "— umum —" sengaja DIHAPUS 10 Des 2026. Nilai
                      kosong membuat barisnya terlihat oleh semua unit bisnis,
                      karena can_see_project() memperlakukan project kosong
                      sebagai "boleh dilihat siapa saja". Penggantinya project
                      bernama "Umum" yang punya unit yang jelas. */}
                  <select
                    value={form.project_id}
                    onChange={(e) => setForm({ ...form, project_id: e.target.value })}
                    style={form.project_id ? undefined : { borderColor: 'var(--amber)' }}
                  >
                    <option value="" disabled>— pilih project —</option>
                    {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <div className="hint" style={form.project_id ? undefined : { color: 'var(--amber)' }}>
                    {form.project_id
                      ? 'Menentukan siapa yang boleh melihat pengajuan ini'
                      : 'Wajib diisi. Bukan milik project manapun? Pilih "Umum".'}
                  </div>
                </div>
              </div>
              <div className="field-row">
                <div className="field">
                  <label>Kategori</label>
                  <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                    {CATEGORIES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                  </select>
                </div>
                <div className="field">
                  <label>Urgensi</label>
                  <select value={form.urgency} onChange={(e) => setForm({ ...form, urgency: e.target.value })}>
                    <option value="normal">Normal</option>
                    <option value="mendesak">Mendesak</option>
                  </select>
                </div>
              </div>
              <div className="field">
                <label>Jumlah (Rp)</label>
                <input value={form.amount} inputMode="numeric"
                  onChange={(e) => setForm({ ...form, amount: e.target.value.replace(/\D/g, '') })}
                  placeholder="500000" />
                {form.amount && <div className="hint">{rupiah(parseInt(form.amount, 10) || 0)}</div>}
              </div>
              <div className="field">
                <label>Bukti (QR / halaman payment)</label>
                <input ref={fileRef} type="file" accept=".pdf,.png,.jpg,.jpeg"
                  onChange={(e) => setFile(e.target.files?.[0] || null)} />
                <div className="hint">{file ? file.name : (editId ? 'Kosongkan bila tidak ingin mengganti bukti lama' : `Opsional · maks ${MAX_MB} MB`)}</div>
              </div>
              <div className="field">
                <label>Keterangan</label>
                <textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Detail keperluan / rincian" />
              </div>
              {error && <p className="error-msg">{error}</p>}
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" onClick={() => setOpen(false)} disabled={busy}>Batal</button>
                <button className="btn primary" onClick={submit}
                  disabled={busy || !form.title.trim() || !form.tanggal || !form.project_id}>
                  {busy ? 'Menyimpan…' : (editId ? 'Simpan perubahan' : 'Ajukan')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal alasan menolak (pengganti window.prompt yang diblokir browser) */}
      {rejectFor && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setRejectFor(null)}>
          <div className="modal" style={{ maxWidth: 400 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow"><span className="sq" style={{ background: 'var(--red)' }} />Tolak pengajuan</div>
                <div className="modal-title">{rejectFor.title}</div>
                <div className="modal-sub">{rupiah(rejectFor.amount)} · {rejectFor.requester_name}</div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setRejectFor(null)}>✕</button>
            </div>
            <div style={{ padding: '18px 24px' }}>
              <div className="field">
                <label>Alasan menolak <span style={{ color: 'var(--text-3)' }}>(opsional, tapi sangat membantu pemohon)</span></label>
                <textarea value={rejectReason} onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="mis. nominal di luar plafon bulan ini, ajukan ulang minggu depan" rows={3} />
              </div>
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" onClick={() => setRejectFor(null)} disabled={actBusy}>Batal</button>
                <button className="btn primary" style={{ background: 'var(--red)', borderColor: 'var(--red)' }}
                  onClick={doReject} disabled={actBusy}>
                  {actBusy ? 'Memproses…' : 'Tolak pengajuan'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Konfirmasi tarik ACC kembali ke Diajukan (superadmin, status Disetujui) */}
      {balikFor && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && !actBusy && setBalikFor(null)}>
          <div className="modal" style={{ maxWidth: 420 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow"><span className="sq" style={{ background: 'var(--amber)' }} />Batalkan ACC</div>
                <div className="modal-title">Kembalikan ke status Diajukan?</div>
                <div className="modal-sub">
                  {balikFor.title} · {rupiah(balikFor.amount)} · {balikFor.requester_name}
                </div>
              </div>
              <button className="btn ghost modal-close" disabled={actBusy} onClick={() => setBalikFor(null)}>&#10005;</button>
            </div>
            <div style={{ padding: '16px 24px' }}>
              <p className="thread-detail">
                Catatan persetujuannya dihapus
                {balikFor.approver_name ? <> — <b>{balikFor.approver_name}</b> tidak lagi tercatat sebagai penyetuju</> : null}
                , dan pengajuan ini kembali masuk antrean ACC. Pengajunya diberi tahu lewat notifikasi.
              </p>
              <p className="hint" style={{ marginTop: 10 }}>
                Isi pengajuannya sendiri (judul, jumlah, tanggal, bukti) tidak berubah. Riwayat pembatalan ini
                tetap tercatat di Log Aktivitas.
              </p>
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" onClick={() => setBalikFor(null)} disabled={actBusy}>Batal</button>
                <button className="btn primary"
                  style={{ background: 'var(--amber)', borderColor: 'var(--amber)' }}
                  onClick={doBalik} disabled={actBusy}>
                  {actBusy ? 'Memproses…' : 'Ya, kembalikan'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Konfirmasi hapus (pengganti window.confirm yang diblokir browser) */}
      {confirmDel && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setConfirmDel(null)}>
          <div className="modal" style={{ maxWidth: 400 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow"><span className="sq" style={{ background: 'var(--red)' }} />Hapus pengajuan</div>
                <div className="modal-title">{confirmDel.title}</div>
                <div className="modal-sub">
                  {rupiah(confirmDel.amount)} · {projName(confirmDel.project_id)} · {confirmDel.requester_name}
                </div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setConfirmDel(null)}>&#10005;</button>
            </div>
            <div style={{ padding: '16px 24px' }}>
              <p className="thread-detail">
                Pengajuan ini akan dihapus permanen beserta bukti yang diunggah, dan tidak bisa dikembalikan.
              </p>
              {confirmDel.status === 'dibayar' && (
                <p className="error-msg" style={{ marginTop: 10 }}>
                  Perhatian: status pengajuan ini sudah <b>Dibayar</b>. Menghapusnya berarti jejak pengeluaran ini
                  hilang dari rekap Finance.
                </p>
              )}
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" onClick={() => setConfirmDel(null)} disabled={actBusy}>Batal</button>
                <button className="btn primary" style={{ background: 'var(--red)', borderColor: 'var(--red)' }}
                  onClick={doDelete} disabled={actBusy}>
                  {actBusy ? 'Menghapus…' : 'Ya, hapus'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </>
  );
}
