'use client';

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import {
  akuLeadUntuk, boleh, domainSingkat, initials, jamTeksMenit, MAKS_FOTO_LEMBUR, MAKS_LINK_LEMBUR,
  MAKS_SESI_LEMBUR, menitBlok, menitLembur, rapikanLink, sesiLembur, TUGAS,
  type OrangRingkas, type OvertimeLink, type OvertimeProof, type OvertimeRequest,
  type OvertimeSession, type Profile, type Project, type Role, type Team,
} from '@/lib/types';

interface Props {
  profile: Profile | null;
  projects: Project[];
  projectFilter: string;
}

const STATUS_META: Record<string, { label: string; color: string }> = {
  diajukan: { label: 'Diajukan', color: 'var(--st-review)' },
  disetujui: { label: 'Disetujui', color: 'var(--green)' },
  ditolak: { label: 'Ditolak', color: 'var(--red)' },
};

/**
 * Tanggal hari ini menurut jam LOKAL (WIB), bukan UTC.
 * toISOString() memakai UTC — antara 00:00 dan 07:00 WIB dia masih menunjuk
 * tanggal kemarin, sehingga tanggal default pengajuan meleset sehari.
 */
function todayLocal(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Cerminan pengecekan tumpang-tindih di trigger `jaga_sesi_lembur`.
 *
 * Ada di dua tempat DENGAN SENGAJA: database yang menolak (itu yang mengikat),
 * layar yang memberi tahu lebih dulu supaya orang tidak menekan Ajukan lalu
 * menerima pesan mentah dari Postgres. Kalau salah satunya diubah, ubah
 * dua-duanya.
 */
function blokBertumpuk(sesi: OvertimeSession[]): boolean {
  const urut = sesi
    .map((s) => {
      const m = s.mulai.split(':').map(Number);
      const awal = m[0] * 60 + m[1];
      return { awal, akhir: awal + menitBlok(s.mulai, s.selesai) };
    })
    .sort((a, b) => a.awal - b.awal);
  for (let i = 1; i < urut.length; i++) {
    if (urut[i].awal < urut[i - 1].akhir) return true;
  }
  // Blok terakhir yang lewat tengah malam menabrak blok pertama.
  if (urut.length > 1) {
    const akhirMaks = Math.max.apply(null, urut.map((u) => u.akhir));
    if (akhirMaks > 1440 && akhirMaks - 1440 > urut[0].awal) return true;
  }
  return false;
}

export default function OvertimeView({ profile, projects, projectFilter }: Props) {
  const [rows, setRows] = useState<OvertimeRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | 'diajukan' | 'disetujui' | 'ditolak'>('all');
  const [scope, setScope] = useState<'saya' | 'tim'>('saya');
  /** 'all' atau kunci orang — lihat peopleKey() di bawah. */
  const [person, setPerson] = useState<string>('all');
  /** Daftar akun login, dipakai mengisi pilihan filter Pemohon. */
  const [users, setUsers] = useState<{ id: string; name: string }[]>([]);
  /**
   * Profil ringkas tiap orang, dikunci per id. Dipakai akuLeadUntuk() untuk
   * menentukan siapa lead seorang pemohon — tanpa ini layar tidak bisa tahu
   * tombol Setujui boleh muncul di baris mana.
   */
  const [orang, setOrang] = useState<Record<string, OrangRingkas>>({});
  const [open, setOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [detail, setDetail] = useState<OvertimeRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    work_date: todayLocal(),
    /** Blok jam kerja. Selalu minimal satu — lihat openModal(). */
    sesi: [{ mulai: '17:00', selesai: '20:00' }] as OvertimeSession[],
    description: '', project_ids: [] as string[],
  });
  /** Tautan hasil pengerjaan yang sedang disusun di modal. */
  const [links, setLinks] = useState<OvertimeLink[]>([]);
  /** Isian tautan yang belum ditambahkan ke daftar. */
  const [linkBaru, setLinkBaru] = useState('');
  const [labelBaru, setLabelBaru] = useState('');
  /** Foto bukti. Maks 5 MB per foto — storage Supabase gratis cuma 1 GB dan
      sudah dipakai bersama bukti Sebaran Harian. Maks 3 foto per pengajuan. */
  const MAX_MB = 5;
  /** Foto BARU yang dipilih di modal, belum diunggah. */
  const [fileBaru, setFileBaru] = useState<File[]>([]);
  /** Foto yang SUDAH tersimpan (hanya terisi saat mengedit). */
  const [fotoLama, setFotoLama] = useState<OvertimeProof[]>([]);
  /** Foto lama yang ditandai untuk dibuang saat Simpan ditekan. */
  const [fotoDibuang, setFotoDibuang] = useState<OvertimeProof[]>([]);
  /** Signed URL foto di modal detail, per path. Umur pendek, diambil ulang
      tiap modal detail dibuka. */
  const [proofUrls, setProofUrls] = useState<Record<string, string>>({});
  /** Foto yang sedang dibuka besar (lightbox). */
  const [fotoBesar, setFotoBesar] = useState<string | null>(null);

  /** Pratinjau foto baru: object URL dibuat sekali per file, lalu dilepas
   *  supaya tidak bocor memori. */
  const [pratinjau, setPratinjau] = useState<string[]>([]);
  useEffect(() => {
    const urls = fileBaru.map((f) => URL.createObjectURL(f));
    setPratinjau(urls);
    return () => { urls.forEach((u) => URL.revokeObjectURL(u)); };
  }, [fileBaru]);

  const sisaSlot = MAKS_FOTO_LEMBUR - (fotoLama.length + fileBaru.length);

  /* ---------------- blok jam di modal ---------------- */

  const menitForm = useMemo(
    () => form.sesi.reduce((a, s) => a + menitBlok(s.mulai, s.selesai), 0),
    [form.sesi],
  );

  const ubahBlok = (i: number, patch: Partial<OvertimeSession>) => {
    setForm((f) => ({
      ...f,
      sesi: f.sesi.map((s, j) => (j === i ? { ...s, ...patch } : s)),
    }));
    setError('');
  };

  const tambahBlok = () => {
    if (form.sesi.length >= MAKS_SESI_LEMBUR) {
      setError(`Maksimal ${MAKS_SESI_LEMBUR} blok jam per pengajuan.`);
      return;
    }
    // Blok baru dimulai dari jam selesai blok terakhir — itu yang paling
    // sering benar, dan sekaligus tidak pernah bertumpuk.
    const akhir = form.sesi[form.sesi.length - 1];
    const m = akhir ? akhir.selesai : '17:00';
    const jam = Number(m.slice(0, 2));
    const lanjut = `${String(Math.min(jam + 1, 23)).padStart(2, '0')}:${m.slice(3, 5)}`;
    setForm((f) => ({ ...f, sesi: f.sesi.concat([{ mulai: m, selesai: lanjut }]) }));
    setError('');
  };

  const buangBlok = (i: number) => {
    setForm((f) => ({ ...f, sesi: f.sesi.filter((_, j) => j !== i) }));
    setError('');
  };

  /** Menambahkan file dari input. Dipotong di sisa slot, ditolak kalau
   *  kebesaran — supaya tidak baru ketahuan saat menekan Simpan. */
  const pilihFoto = (list: FileList | null) => {
    if (!list) return;
    // Array.from — BUKAN [...list]. tsconfig repo target ES5, spread pada
    // FileList/Set gagal saat build di Vercel.
    const dipilih = Array.from(list);
    const kebesaran = dipilih.filter((f) => f.size > MAX_MB * 1024 * 1024);
    const muat = dipilih.filter((f) => f.size <= MAX_MB * 1024 * 1024).slice(0, Math.max(sisaSlot, 0));
    if (muat.length) setFileBaru(fileBaru.concat(muat));
    if (kebesaran.length) {
      setError(`${kebesaran.length} foto dilewati karena lebih dari ${MAX_MB} MB.`);
    } else if (dipilih.length > muat.length) {
      setError(`Maksimal ${MAKS_FOTO_LEMBUR} foto — sisanya tidak ikut.`);
    } else {
      setError('');
    }
  };

  /** Tautan tersimpan milik satu pengajuan. Baris lama belum punya kolomnya,
   *  jadi dijaga agar tetap terbaca sebagai daftar kosong. */
  const linkDari = (o: OvertimeRequest): OvertimeLink[] =>
    (Array.isArray(o.work_links) ? o.work_links : []);

  /** Menambahkan tautan dari isian ke daftar. Dipakai tombol dan tombol Enter. */
  const tambahLink = () => {
    if (links.length >= MAKS_LINK_LEMBUR) {
      setError(`Maksimal ${MAKS_LINK_LEMBUR} tautan per pengajuan.`);
      return;
    }
    const rapi = rapikanLink(linkBaru);
    if (!rapi) { setError('Tautannya belum benar. Contoh: kig-beta.vercel.app/dashboard'); return; }
    if (links.some((l) => l.url === rapi)) { setError('Tautan itu sudah ada di daftar.'); return; }
    setLinks(links.concat([{ url: rapi, label: labelBaru.trim() }]));
    setLinkBaru('');
    setLabelBaru('');
    setError('');
  };

  /** Foto tersimpan milik satu pengajuan, sudah menangani baris lama yang
   *  masih memakai kolom proof_path tunggal. */
  const fotoDari = (o: OvertimeRequest): OvertimeProof[] => {
    const baru = Array.isArray(o.proofs) ? o.proofs : [];
    if (baru.length) return baru;
    if (o.proof_path) return [{ path: o.proof_path, name: o.proof_name || 'Foto bukti' }];
    return [];
  };

  /**
   * Wewenang memutuskan lembur = DUA syarat, harus dua-duanya:
   *
   *   1. matriks Izin Peran  -> boleh('lembur_putuskan'), artinya "boleh ikut
   *      memutuskan sama sekali"
   *   2. Bagan Tim           -> akuLeadUntuk(), artinya "punya SIAPA"
   *
   * Cerminan policy ot_update di database:
   *   boleh('lembur_putuskan') AND can_see_project(project_id) AND is_lead_for(requester_id)
   *
   * Sebelum 18 Sep 2026 layar hanya bertanya syarat pertama, jadi 19 orang
   * melihat tombol Setujui di lembur siapa pun. Database sudah menutupnya,
   * dan penolakan RLS lewat USING tidak memunculkan error — hanya 0 baris.
   * Jadi tombol yang salah muncul terasa seperti aplikasi macet.
   */
  const bisaPutuskanMilik = (requesterId: string | null) =>
    boleh(profile, TUGAS.lemburPutuskan)
    && akuLeadUntuk(profile, requesterId ? (orang[requesterId] || null) : null);

  /** true kalau akun ini lead bagi SIAPA PUN — dipakai menyalakan mode "Semua tim". */
  const canApprove = boleh(profile, TUGAS.lemburPutuskan);
  /** Hanya superadmin yang boleh menghapus pengajuan milik orang lain. */
  // Cerminan policy ot_delete:
  //   (requester_id = auth.uid() AND status='diajukan') OR boleh('lembur_hapus_orang')
  const isSuper = boleh(profile, TUGAS.lemburHapusOrang);

  /**
   * Boleh membatalkan ACC lembur.
   *
   * Cerminan trigger `jaga_kolom_keputusan_lembur` di database, yang menuliskan
   * syaratnya persis begini: hanya superadmin, dan HANYA dari status
   * `disetujui`. Yang `ditolak` tidak boleh — itu bukan kasus salah ACC.
   *
   * Sengaja TIDAK memakai matriks Izin Peran, dan sengaja TIDAK memakai
   * `isSuper` di atas. `isSuper` bertanya ke matriks (`lembur_hapus_orang`),
   * yang bisa dicentangkan ke manager lewat Kelola Akses — sementara database
   * menuntut role `superadmin`. Kalau layar memakai `isSuper`, manager yang
   * dicentang akan melihat tombolnya lalu ditolak database. Tombol yang muncul
   * tanpa bisa dipakai lebih buruk daripada tombol yang tidak ada.
   */
  const bisaBalikkan = (o: OvertimeRequest) =>
    profile?.role === 'superadmin' && o.status === 'disetujui';

  /**
   * window.confirm / prompt / alert DIBLOKIR di lingkungan ini — tombol yang
   * memakainya tidak melakukan apa pun tanpa pesan apa pun. Semua diganti
   * modal & toast di dalam aplikasi.
   */
  const [toast, setToast] = useState('');
  const [confirmDel, setConfirmDel] = useState<OvertimeRequest | null>(null);
  /** Pengajuan yang sedang dikonfirmasi untuk ditarik kembali ke Diajukan. */
  const [balikFor, setBalikFor] = useState<OvertimeRequest | null>(null);
  const [rejectFor, setRejectFor] = useState<OvertimeRequest | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [actBusy, setActBusy] = useState(false);

  const flashToast = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast((t) => (t === m ? '' : t)), 3200);
  };

  /**
   * silent = true → muat ulang tanpa menyalakan layar "Memuat…".
   * Dipakai oleh realtime dan oleh aksi simpan: kalau tidak, tiap perubahan
   * dari orang lain membuat seluruh halaman berkedip.
   */
  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    let q = supabase.from('overtime_requests').select('*').order('work_date', { ascending: false });
    // `contains` supaya lembur yang mencakup beberapa project ikut muncul di
    // tiap project-nya, bukan cuma di project utama.
    if (projectFilter !== 'all') q = q.contains('project_ids', [projectFilter]);
    const { data, error: errRows } = await q;
    // `data || []` sengaja TIDAK dipakai lagi. PostgREST mengembalikan
    // data: null saat gagal dan data: [] saat memang kosong; menyamakan
    // keduanya membuat kegagalan sesaat — misalnya 401 saat token login
    // sedang diperbarui — terbaca sebagai "belum ada pengajuan" dan
    // layarnya terlihat bersih padahal datanya ada. Pola yang sama sudah
    // diperbaiki di Board 28 Sep 2026.
    if (!errRows && data) setRows(data as OvertimeRequest[]);

    // Daftar akun diambil dari tabel profiles supaya setiap user baru yang
    // ditambahkan lewat Kelola Akses langsung muncul di filter — tanpa perlu
    // mengubah kode. Kalau RLS menutup tabel ini untuk sebagian peran,
    // errornya sengaja diabaikan: daftarnya masih bisa disusun dari data
    // lembur yang ada (lihat peopleOptions).
    // role/team/vertical/lead_id WAJIB ikut diambil: itulah bahan akuLeadUntuk()
    // untuk menentukan siapa lead seorang pemohon. Tanpa lead_id, layar jatuh
    // ke tangga otomatis sementara database sudah memakai penunjukan Bagan Tim —
    // tombol Setujui muncul lalu ditolak diam-diam.
    const { data: prof } = await supabase
      .from('profiles')
      .select('id, full_name, email, role, team, vertical, lead_id')
      .eq('is_active', true);
    const daftar = (prof as {
      id: string; full_name: string | null; email: string;
      role: Role; team: Team | null; vertical: string | null; lead_id: string | null;
    }[]) || [];
    setUsers(daftar.map((u) => ({ id: u.id, name: u.full_name || u.email })));
    const peta: Record<string, OrangRingkas> = {};
    daftar.forEach((u) => {
      peta[u.id] = {
        id: u.id,
        nama: u.full_name || u.email,
        role: u.role,
        team: u.team,
        vertical: u.vertical,
        lead_id: u.lead_id,
      };
    });
    setOrang(peta);

    if (!silent) setLoading(false);
  }, [projectFilter]);

  useEffect(() => { load(); }, [load]);

  /**
   * Realtime — layar ikut berubah begitu ada yang mengajukan, menyetujui,
   * menolak, atau menghapus lembur. Tidak perlu refresh manual.
   *
   * Penyegarannya SENYAP (load(true)) supaya tidak ada kedipan, dan ditunda
   * 250 ms: satu aksi bisa memicu beberapa kejadian beruntun, dan tanpa jeda
   * ini database dipanggil berkali-kali untuk hasil yang sama.
   *
   * ⚠️ Butuh Replication tabel overtime_requests dinyalakan di Supabase.
   * Kalau belum, kodenya tetap aman — hanya tidak terjadi apa-apa.
   */
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const segarkan = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { load(true); }, 250);
    };

    const ch = supabase
      .channel('overtime-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'overtime_requests' }, segarkan)
      .subscribe();

    return () => {
      if (timer) clearTimeout(timer);
      supabase.removeChannel(ch);
    };
  }, [load]);

  const openModal = () => {
    setEditId(null);
    setForm({
      work_date: todayLocal(),
      sesi: [{ mulai: '17:00', selesai: '20:00' }],
      description: '',
      project_ids: projectFilter !== 'all' ? [projectFilter] : [],
    });
    setFileBaru([]);
    setFotoLama([]);
    setFotoDibuang([]);
    setLinks([]);
    setLinkBaru('');
    setLabelBaru('');
    setError('');
    setOpen(true);
  };

  const openEdit = (o: OvertimeRequest) => {
    setDetail(null);
    setEditId(o.id);
    setForm({
      work_date: o.work_date,
      sesi: sesiLembur(o),
      description: o.description,
      project_ids: idsProject(o),
    });
    setFileBaru([]);
    setFotoLama(fotoDari(o));
    setFotoDibuang([]);
    setLinks(linkDari(o));
    setLinkBaru('');
    setLabelBaru('');
    setError('');
    setOpen(true);
  };

  const submit = async () => {
    if (!profile) return;
    if (!form.description.trim()) { setError('Isi dulu apa yang dikerjakan.'); return; }
    /**
     * Project wajib diisi sejak 10 Des 2026.
     *
     * Alasannya bukan kerapian, tapi kebocoran antar unit bisnis. Aturan
     * `can_see_project()` di database punya cabang "kalau project-nya kosong,
     * siapa pun boleh lihat". Jadi pengajuan tanpa project terlihat oleh
     * SEMUA unit, termasuk unit yang seharusnya terpisah. Saat diperiksa ada
     * 172 pengajuan lembur seperti itu; semuanya sudah dipindah ke project
     * "Umum" supaya ada tempat yang jelas untuk pekerjaan non-project.
     */
    if (form.project_ids.length === 0) {
      setError('Pilih minimal satu project. Kalau memang bukan pekerjaan project manapun, pilih "Umum".');
      return;
    }
    if (form.sesi.length === 0) { setError('Isi minimal satu blok jam.'); return; }
    if (form.sesi.some((s) => !s.mulai || !s.selesai)) {
      setError('Ada blok jam yang belum lengkap.'); return;
    }
    if (form.sesi.some((s) => s.mulai === s.selesai)) {
      setError('Jam mulai dan selesai dalam satu blok tidak boleh sama.'); return;
    }
    if (blokBertumpuk(form.sesi)) {
      setError('Ada blok jam yang bertumpuk — jamnya akan terhitung dua kali.'); return;
    }
    if (fotoLama.length + fileBaru.length > MAKS_FOTO_LEMBUR) {
      setError(`Maksimal ${MAKS_FOTO_LEMBUR} foto per pengajuan.`); return;
    }
    setBusy(true); setError('');

    // Unggah foto baru satu per satu. Kalau ada yang gagal, yang sudah
    // terlanjur naik dibuang lagi supaya tidak jadi sampah di storage.
    const terunggah: OvertimeProof[] = [];
    for (let i = 0; i < fileBaru.length; i++) {
      const f = fileBaru[i];
      const aman = f.name.replace(/[^\w.\-]+/g, '_');
      const path = `${profile.id}/${Date.now()}_${i}_${aman}`;
      const up = await supabase.storage.from('lembur').upload(path, f);
      if (up.error) {
        if (terunggah.length) {
          await supabase.storage.from('lembur').remove(terunggah.map((p) => p.path));
        }
        setBusy(false);
        setError(`Gagal mengunggah "${f.name}". Pengajuan belum tersimpan.`);
        return;
      }
      terunggah.push({ path, name: f.name });
    }
    const bukti: OvertimeProof[] = fotoLama.concat(terunggah);

    // Urutkan dulu supaya selubung yang dikirim masuk akal walau bloknya
    // diisi acak. Database tetap menghitung ulang sendiri lewat trigger
    // `jaga_sesi_lembur` — ini cuma supaya nilai awalnya tidak aneh.
    const sesiUrut = form.sesi.slice().sort((a, b) => a.mulai.localeCompare(b.mulai));

    const payload: Record<string, unknown> = {
      // project_id tetap diisi project pertama: policy RLS lama masih
      // memakainya, jadi kalau dikosongkan pengajuannya bisa ditolak database.
      project_id: form.project_ids[0] || null,
      project_ids: form.project_ids,
      work_date: form.work_date,
      sessions: sesiUrut,
      // start_time/end_time tetap dikirim karena kolomnya NOT NULL. Nilainya
      // ditimpa trigger jadi selubung terluar yang sebenarnya.
      start_time: sesiUrut[0].mulai,
      end_time: sesiUrut[sesiUrut.length - 1].selesai,
      description: form.description.trim(),
      // Ditulis apa adanya — daftar hasil susunan di modal, jadi menghapus
      // tautan pun ikut tersimpan.
      work_links: links,
    };
    // Daftar foto selalu ditulis apa adanya: gabungan foto lama yang tidak
    // dibuang + foto baru. Jadi menghapus foto pun tersimpan.
    payload.proofs = bukti;
    // Kolom tunggal lama dikosongkan supaya tidak ada foto dobel di tampilan
    // (fotoDari() memakai proof_path hanya kalau proofs masih kosong).
    payload.proof_path = null;
    payload.proof_name = null;

    let err;
    // .select('id') wajib: UPDATE/DELETE yang ditolak RLS mengenai 0 baris
    // TANPA error. Tanpa ini, gagal simpan terlihat seperti berhasil.
    let kena = 1;
    if (editId) {
      const r = await supabase.from('overtime_requests').update(payload).eq('id', editId).select('id');
      err = r.error;
      kena = r.data ? r.data.length : 0;
    } else {
      const r = await supabase.from('overtime_requests').insert({
        ...payload, requester_id: profile.id, requester_name: profile.full_name || profile.email,
      }).select('id');
      err = r.error;
      kena = r.data ? r.data.length : 0;
    }
    if (err || kena === 0) {
      // Simpan gagal — foto yang baru saja naik dibuang lagi.
      if (terunggah.length) {
        await supabase.storage.from('lembur').remove(terunggah.map((p) => p.path));
      }
      setBusy(false);
      // Pesan dari trigger blok jam sudah berbahasa manusia, jadi ditampilkan
      // apa adanya. Sisanya diganti kalimat yang lebih membantu.
      const pesanTrigger = err && /blok jam/i.test(err.message) ? err.message : null;
      setError(pesanTrigger
        || (err ? 'Gagal menyimpan pengajuan.' : 'Tidak tersimpan — kamu tidak punya izin mengubah pengajuan ini.'));
      return;
    }

    // Baru sekarang foto yang dibuang benar-benar dihapus dari storage,
    // supaya kalau simpan gagal fotonya masih utuh.
    if (fotoDibuang.length) {
      await supabase.storage.from('lembur').remove(fotoDibuang.map((p) => p.path));
    }

    setBusy(false);
    setOpen(false);
    setFileBaru([]);
    setFotoLama([]);
    setFotoDibuang([]);
    load(true);
  };

  /** Menyetujui langsung; menolak lewat modal alasan (lihat rejectFor). */
  const decide = async (o: OvertimeRequest, approve: boolean, reason: string | null = null) => {
    if (!profile) return;
    setActBusy(true);
    const { data, error: err } = await supabase.from('overtime_requests').update({
      status: approve ? 'disetujui' : 'ditolak',
      approver_id: profile.id,
      approver_name: profile.full_name || profile.email,
      decided_at: new Date().toISOString(),
      reject_reason: reason,
    }).eq('id', o.id).select('id');
    setActBusy(false);
    if (err) {
      flashToast(`Gagal — ${err.message}`);
      return;
    }
    // Penolakan RLS lewat USING tidak memunculkan error, hanya 0 baris. Tanpa
    // pemeriksaan ini tombolnya terasa "diklik tapi tidak terjadi apa-apa".
    if (!data || data.length === 0) {
      flashToast(`Ditolak — hanya lead ${o.requester_name || 'pemohon'} di Bagan Tim yang bisa memutuskan lembur ini.`);
      setDetail(null);
      setRejectFor(null);
      load(true);
      return;
    }
    flashToast(approve ? 'Lembur disetujui.' : 'Lembur ditolak.');
    setDetail(null);
    setRejectFor(null);
    setRejectReason('');
    load(true);
  };

  /**
   * Menarik ACC kembali ke Diajukan. Dipakai kalau ada salah setujui.
   *
   * Kolom keputusan (`approver_id`, `approver_name`, `decided_at`,
   * `reject_reason`) sengaja TIDAK dikosongkan dari sini — trigger database
   * yang melakukannya. Kalau layar yang mengosongkan, satu jalur update lain
   * yang lupa ikut membersihkan akan menyisakan baris "Diajukan" yang masih
   * menyimpan nama penyetuju.
   */
  const doBalik = async () => {
    const o = balikFor;
    if (!o) return;
    setActBusy(true);
    const { data, error: err } = await supabase
      .from('overtime_requests').update({ status: 'diajukan' }).eq('id', o.id).select('id');
    setActBusy(false);
    setBalikFor(null);
    if (err) {
      // Pesan dari trigger sudah berbahasa manusia ("Hanya superadmin yang
      // boleh…"), jadi ditampilkan apa adanya, bukan diganti kalimat umum.
      flashToast(err.message);
      return;
    }
    // RLS yang menolak lewat USING tidak memunculkan error, hanya 0 baris.
    if (!data || data.length === 0) {
      flashToast('Tidak ada yang berubah — wewenang akunmu tidak mencukupi untuk pengajuan ini.');
      return;
    }
    flashToast('Pengajuan dikembalikan ke Diajukan — persetujuan sebelumnya dibatalkan.');
    setDetail(null);
    load(true);
  };

  /** Penghapusan sebenarnya. Konfirmasinya ditangani modal confirmDel. */
  /** URL foto bukti berumur pendek; diambil ulang tiap modal detail dibuka. */
  useEffect(() => {
    let batal = false;
    setProofUrls({});
    setFotoBesar(null);
    if (!detail) return;
    const daftar = fotoDari(detail);
    if (!daftar.length) return;
    supabase.storage.from('lembur')
      .createSignedUrls(daftar.map((p) => p.path), 300)
      .then(({ data }) => {
        if (batal || !data) return;
        const peta: Record<string, string> = {};
        data.forEach((d) => { if (d.path && d.signedUrl) peta[d.path] = d.signedUrl; });
        setProofUrls(peta);
      });
    return () => { batal = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail]);

  const doDelete = async (o: OvertimeRequest) => {
    setActBusy(true);
    // Buang fotonya lebih dulu supaya tidak jadi sampah yang tetap makan kuota.
    const fotoIkut = fotoDari(o);
    if (fotoIkut.length) {
      await supabase.storage.from('lembur').remove(fotoIkut.map((p) => p.path));
    }
    const { error: err } = await supabase.from('overtime_requests').delete().eq('id', o.id);
    setActBusy(false);
    setConfirmDel(null);
    if (err) {
      flashToast(`Gagal menghapus — ${err.message}`);
      return;
    }
    flashToast('Pengajuan lembur dihapus.');
    setDetail(null);
    load(true);
  };

  /** Boleh menghapus: superadmin (apa pun status & pemiliknya), atau pemilik
   *  selama pengajuannya masih menunggu keputusan. */
  const bolehHapus = (o: OvertimeRequest) =>
    isSuper || (o.status === 'diajukan' && o.requester_id === profile?.id);

  const projName = (id: string | null) => projects.find((p) => p.id === id)?.name || '—';

  /** Larik project sebuah pengajuan. Baris lama yang belum sempat terisi
      larik tetap terbaca lewat project_id-nya. */
  const idsProject = (o: OvertimeRequest): string[] =>
    (o.project_ids && o.project_ids.length ? o.project_ids : (o.project_id ? [o.project_id] : []));

  /** Semua nama project dirangkai jadi satu teks. */
  const namaProject = (o: OvertimeRequest): string => {
    const ids = idsProject(o);
    if (!ids.length) return '— umum —';
    return ids.map((id) => projName(id)).join(', ');
  };
  const fmtDate = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short' });

  /** Ringkasan jam untuk baris tabel: blok pertama + berapa blok lagi. */
  const jamRingkas = (o: OvertimeRequest) => {
    const s = sesiLembur(o);
    return { pertama: `${s[0].mulai}–${s[0].selesai}`, sisa: s.length - 1 };
  };

  /**
   * Kunci identitas pemohon. Pakai requester_id kalau ada — nama bisa berubah
   * atau kembar, ID tidak. Baris lama yang tidak punya id disimpan dengan
   * awalan 'nama:' supaya riwayatnya tetap bisa disaring.
   */
  const peopleKey = (r: OvertimeRequest) =>
    r.requester_id || `nama:${r.requester_name || '—'}`;

  /**
   * Pilihan filter Pemohon = gabungan dua sumber:
   *  1. akun aktif dari Kelola Akses — supaya orang baru langsung muncul
   *  2. nama yang benar-benar ada di data lembur — supaya riwayat orang yang
   *     akunnya sudah dihapus tidak ikut hilang dari filter
   */
  const peopleOptions = useMemo(() => {
    const map = new Map<string, string>();
    users.forEach((u) => map.set(u.id, u.name));
    rows.forEach((r) => {
      const k = peopleKey(r);
      if (!map.has(k)) map.set(k, r.requester_name || '—');
    });
    return Array.from(map, ([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'id'));
  }, [users, rows]);

  /** Dasar semua hitungan di layar ini — KPI, tabel, dan rekap ikut filter orang. */
  const personRows = useMemo(
    () => (person === 'all' ? rows : rows.filter((r) => peopleKey(r) === person)),
    [rows, person],
  );

  const scoped = useMemo(
    () => personRows.filter((r) => (scope === 'saya' ? r.requester_id === profile?.id : true)),
    [personRows, scope, profile],
  );
  const filtered = useMemo(
    () => scoped.filter((r) => filter === 'all' || r.status === filter),
    [scoped, filter],
  );

  /* ------------------------------------------------------------------ *
   * Pengelompokan per bulan
   *
   * Sebelum ini seluruh pengajuan menumpuk jadi satu daftar. Per 26 Okt
   * 2026 isinya 527 baris untuk 3 bulan, dan 123 yang menunggu keputusan
   * tenggelam di antaranya. Pengelompokan ini murni tampilan: datanya
   * tetap diambil sekaligus seperti sebelumnya, cuma disusun per bulan.
   * ------------------------------------------------------------------ */

  /** 'YYYY-MM' dari kolom work_date yang bertipe date ('YYYY-MM-DD').
   *  Dipotong sebagai teks, BUKAN lewat new Date(), supaya tidak ada
   *  pergeseran zona waktu seperti yang dijelaskan di todayLocal(). */
  const kunciBulan = (d: string) => (d || '').slice(0, 7);

  const labelBulan = (k: string) => {
    const b = new Date(k + '-01T00:00:00');
    return b.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
  };

  /** Bulan berjalan menurut jam lokal — ini yang dibuka otomatis. */
  const bulanIni = todayLocal().slice(0, 7);

  /** Bulan yang sengaja ditutup pengguna, atau dibuka padahal bawaannya tutup.
   *  Nilai true berarti TERTUTUP. Bulan yang belum pernah disentuh tidak ada
   *  di sini sama sekali, dan nasibnya ditentukan bulanTerbuka() di bawah. */
  const [bulanTutup, setBulanTutup] = useState<Record<string, boolean>>({});

  /**
   * Daftar bulan beserta isinya.
   *
   * `filtered` sudah urut work_date menurun dari query, jadi urutan bulannya
   * ikut menurun tanpa perlu disortir ulang. Kalau suatu saat urutan query
   * diubah, sortir di bawah yang menjaganya tetap benar.
   */
  const bulanan = useMemo(() => {
    const peta: Record<string, {
      kunci: string; items: OvertimeRequest[];
      menit: number; menunggu: number;
    }> = {};
    const urut: string[] = [];
    filtered.forEach((r) => {
      const k = kunciBulan(r.work_date);
      if (!peta[k]) { peta[k] = { kunci: k, items: [], menit: 0, menunggu: 0 }; urut.push(k); }
      peta[k].items.push(r);
      peta[k].menit += menitLembur(r);
      if (r.status === 'diajukan') peta[k].menunggu += 1;
    });
    urut.sort((a, b) => b.localeCompare(a));
    return urut.map((k) => peta[k]);
  }, [filtered]);

  /**
   * Bawaannya: bulan berjalan terbuka, bulan lama tertutup.
   *
   * Kalau hasil saringan cuma menyisakan SATU bulan, bulan itu selalu
   * dibuka — tanpa aturan ini, menyaring "Ditolak" bisa menghasilkan layar
   * yang isinya satu baris kelompok tertutup dan terlihat seperti kosong.
   */
  const bulanTerbuka = (k: string) => {
    if (bulanan.length === 1) return true;
    const disentuh = Object.prototype.hasOwnProperty.call(bulanTutup, k);
    return disentuh ? !bulanTutup[k] : k === bulanIni;
  };

  const setelBulan = (k: string) => {
    // Dihitung di luar updater: di dalam updater, bulanTerbuka() tetap
    // membaca state hasil render ini, bukan `s`, jadi lebih jujur
    // menghitungnya sekali di sini.
    const tutupkan = bulanTerbuka(k);
    setBulanTutup((s) => {
      const baru: Record<string, boolean> = {};
      // Disalin manual, bukan { ...s }: tsconfig repo bertarget ES5 dan
      // spread pada objek di sini sudah pernah jadi sumber masalah.
      Object.keys(s).forEach((x) => { baru[x] = s[x]; });
      baru[k] = tutupkan;
      return baru;
    });
  };

  const semuaBulan = (tutup: boolean) =>
    setBulanTutup(() => {
      const baru: Record<string, boolean> = {};
      bulanan.forEach((b) => { baru[b.kunci] = tutup; });
      return baru;
    });

  /**
   * Rekap & KPI memakai `scoped`, bukan `personRows` — supaya ikut tombol
   * "Lembur saya / Semua tim" persis seperti tabelnya.
   *
   * Sebelumnya keduanya memakai data penuh, sehingga di layar yang sama tabel
   * bisa menampilkan 1 baris sementara rekap di bawahnya menampilkan 3 orang.
   * Yang TIDAK ikut cuma saringan status (Diajukan/Disetujui/Ditolak) — rekap
   * memang perlu semuanya untuk bisa memisahkan mana yang disetujui.
   */
  /** Bahan Rekap Jam: hanya yang disetujui, belum disaring bulan. */
  const rekapSumber = useMemo(
    () => scoped.filter((r) => r.status === 'disetujui'),
    [scoped],
  );

  /** Bulan apa saja yang punya jam disetujui, untuk deret tombol di Rekap Jam. */
  const bulanRekapOpsi = useMemo(() => {
    const peta: Record<string, number> = {};
    const urut: string[] = [];
    rekapSumber.forEach((r) => {
      const k = kunciBulan(r.work_date);
      if (peta[k] === undefined) { peta[k] = 0; urut.push(k); }
      peta[k] += menitLembur(r);
    });
    urut.sort((a, b) => b.localeCompare(a));
    return urut.map((k) => ({ kunci: k, menit: peta[k] }));
  }, [rekapSumber]);

  /** Bulan yang sedang dilihat di Rekap Jam. Bawaannya bulan berjalan. */
  const [rekapBulan, setRekapBulan] = useState<string>(bulanIni);

  /**
   * Bulan yang benar-benar dipakai menghitung.
   *
   * Pilihan pengguna bisa jadi tidak ada isinya — misalnya dia memilih
   * Oktober lalu mengganti saringan ke "Lembur saya" dan ternyata bulan itu
   * kosong untuknya. Daripada menampilkan rekap kosong yang terlihat seperti
   * kerusakan, layar jatuh ke bulan terbaru yang ada isinya.
   */
  const bulanRekapAktif = useMemo(() => {
    if (rekapBulan === 'all') return 'all';
    const ada = bulanRekapOpsi.some((b) => b.kunci === rekapBulan);
    if (ada) return rekapBulan;
    return bulanRekapOpsi.length > 0 ? bulanRekapOpsi[0].kunci : 'all';
  }, [rekapBulan, bulanRekapOpsi]);

  const rekap = useMemo(() => {
    const dipakai = bulanRekapAktif === 'all'
      ? rekapSumber
      : rekapSumber.filter((r) => kunciBulan(r.work_date) === bulanRekapAktif);
    const map = new Map<string, {
      key: string; name: string; menit: number; count: number;
      /** Rincian pengajuannya, supaya kartunya bisa dibuka untuk melihat
       *  pekerjaan apa saja yang menghasilkan jam tersebut. */
      items: OvertimeRequest[];
    }>();
    dipakai.forEach((r) => {
      const key = peopleKey(r);
      const cur = map.get(key) || { key, name: r.requester_name || '—', menit: 0, count: 0, items: [] };
      cur.menit += menitLembur(r);
      cur.count += 1;
      cur.items.push(r);
      map.set(key, cur);
    });
    return Array.from(map.values())
      .map((v) => ({ ...v, items: v.items.sort((a, b) => b.work_date.localeCompare(a.work_date)) }))
      .sort((a, b) => b.menit - a.menit);
  }, [rekapSumber, bulanRekapAktif]);

  /** Kartu rekap yang sedang dibuka rinciannya. */
  const [openRekap, setOpenRekap] = useState<string | null>(null);

  /** Isi kartu yang sedang dibuka. Dicari dari `rekap` yang sudah tersaring
   *  bulan, jadi kalau orangnya tidak ada di bulan yang dipilih, panelnya
   *  ikut hilang sendiri — tidak perlu dibersihkan lewat useEffect. */
  const rekapBuka = openRekap ? (rekap.filter((r) => r.key === openRekap)[0] || null) : null;

  /** Total jam disetujui SELURUH periode, untuk kartu KPI di atas layar.
   *  Sengaja tidak memakai `rekap`, karena sejak Rekap Jam disaring per bulan
   *  angka itu tidak lagi mewakili keseluruhan. */
  const totalMenitDisetujui = useMemo(
    () => rekapSumber.reduce((a, r) => a + menitLembur(r), 0),
    [rekapSumber],
  );

  // `scoped` sudah menerapkan Lembur saya / Semua tim, jadi tidak perlu diulang di sini.
  const myPending = scoped.filter((r) => r.status === 'diajukan').length;

  return (
    <>
      <div className="topbar">
        <div style={{ display: 'flex', alignItems: 'baseline' }}>
          <h2>Lembur</h2>
          <span className="top-note">{scoped.length} pengajuan</span>
        </div>
        <div className="top-actions">
          <button className="btn primary" onClick={openModal}>+ Ajukan lembur</button>
        </div>
      </div>

      <div className="content-area">
        <div className="kpi-row">
          <div className="kpi"><div className="kpi-label">Menunggu keputusan</div><div className="kpi-value" style={{ color: 'var(--st-review)' }}>{myPending}</div></div>
          <div className="kpi"><div className="kpi-label">Disetujui (pengajuan)</div><div className="kpi-value" style={{ color: 'var(--green)' }}>{scoped.filter((r) => r.status === 'disetujui').length}</div></div>
          <div className="kpi"><div className="kpi-label">Total jam disetujui</div><div className="kpi-value" style={{ fontSize: 20 }}>{jamTeksMenit(totalMenitDisetujui)}</div></div>
        </div>

        <div className="team-filter" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 6 }}>
            {(['all', 'diajukan', 'disetujui', 'ditolak'] as const).map((f) => (
              <button key={f} className={`chip-btn ${filter === f ? 'active' : ''}`} onClick={() => setFilter(f)}>
                {f === 'all' ? 'Semua' : STATUS_META[f].label}
              </button>
            ))}
            {/* Muncul hanya kalau memang ada lebih dari satu bulan untuk
                dilipat. Dengan satu bulan, tombolnya tidak ada gunanya. */}
            {bulanan.length > 1 && (
              <>
                <span style={{ width: 1, background: 'var(--border)', margin: '0 2px' }} />
                <button className="chip-btn" onClick={() => semuaBulan(false)} title="Buka semua bulan">
                  Buka semua
                </button>
                <button className="chip-btn" onClick={() => semuaBulan(true)} title="Lipat semua bulan">
                  Tutup semua
                </button>
              </>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            {/* Filter per orang hanya untuk yang berwenang melihat lembur tim —
                buat anggota biasa pilihannya tidak ada gunanya dan justru
                memperlihatkan nama rekan yang tidak perlu dia lihat. */}
            {canApprove && (
              <select
                value={person}
                onChange={(e) => {
                  const v = e.target.value;
                  setPerson(v);
                  // Memilih orang lain sementara tampilan masih "Lembur saya"
                  // akan menghasilkan tabel kosong dan terlihat seperti bug.
                  if (v !== 'all') setScope('tim');
                }}
                style={{
                  padding: '6px 10px', borderRadius: 8, fontSize: 12.5, fontWeight: 600,
                  background: person === 'all' ? 'var(--raised)' : 'var(--accent-soft)',
                  border: `1px solid ${person === 'all' ? 'var(--border-strong)' : 'var(--accent)'}`,
                  color: person === 'all' ? 'var(--text-2)' : 'var(--accent)',
                  maxWidth: 200,
                }}
                title="Saring berdasarkan pemohon"
              >
                <option value="all">Semua orang ({peopleOptions.length})</option>
                {peopleOptions.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            )}
            <button className={`chip-btn ${scope === 'saya' ? 'active' : ''}`}
              onClick={() => { setScope('saya'); setPerson('all'); }}>Lembur saya</button>
            {canApprove && <button className={`chip-btn ${scope === 'tim' ? 'active' : ''}`} onClick={() => setScope('tim')}>Semua tim</button>}
          </div>
        </div>

        <div className="table-wrap">
          {loading ? <p className="empty">Memuat…</p> : filtered.length === 0 ? (
            <p className="empty">Belum ada pengajuan lembur pada filter ini.</p>
          ) : (
            <table>
              <thead>
                <tr><th>Tanggal</th><th>Jam</th><th>Durasi</th><th>Project</th><th>Yang dikerjakan</th><th>Pemohon</th><th>Status</th><th style={{ width: 150 }}></th></tr>
              </thead>
              <tbody>
                {bulanan.map((b) => {
                  const buka = bulanTerbuka(b.kunci);
                  return (
                  <Fragment key={b.kunci}>
                    <tr
                      className="ot-bulan"
                      onClick={() => setelBulan(b.kunci)}
                      style={{ cursor: 'pointer' }}
                      title={buka ? 'Klik untuk melipat bulan ini' : 'Klik untuk membuka bulan ini'}
                    >
                      <td colSpan={8} style={{ background: 'var(--raised)', borderTop: '2px solid var(--border-strong)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 10, color: 'var(--text-3)', width: 10, display: 'inline-block' }}>
                            {buka ? '▾' : '▸'}
                          </span>
                          <b style={{ fontSize: 13 }}>{labelBulan(b.kunci)}</b>
                          <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                            {b.items.length} pengajuan · {jamTeksMenit(b.menit)}
                          </span>
                          {b.menunggu > 0 && (
                            <span
                              title={`${b.menunggu} pengajuan masih menunggu keputusan`}
                              style={{
                                fontSize: 10.5, fontWeight: 700, padding: '1px 7px', borderRadius: 20,
                                background: 'var(--accent-soft)', color: 'var(--st-review)',
                              }}
                            >
                              {b.menunggu} menunggu
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                    {buka && b.items.map((o) => {
                  const jr = jamRingkas(o);
                  return (
                  <tr key={o.id} className="tracker-row" onClick={() => setDetail(o)}>
                    <td><b>{fmtDate(o.work_date)}</b></td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {jr.pertama}
                      {jr.sisa > 0 && (
                        <span
                          title={sesiLembur(o).map((s) => `${s.mulai}–${s.selesai}`).join('\n')}
                          style={{
                            marginLeft: 6, fontSize: 10.5, fontWeight: 700, padding: '1px 6px',
                            borderRadius: 20, background: 'var(--accent-soft)', color: 'var(--accent)',
                          }}
                        >
                          +{jr.sisa} blok
                        </span>
                      )}
                    </td>
                    <td><b>{jamTeksMenit(menitLembur(o))}</b></td>
                    <td>{namaProject(o)}</td>
                    <td>
                      <span className="ot-desc-clip">{o.description}</span>
                      {fotoDari(o).length > 0 && (
                        <span
                          title={`${fotoDari(o).length} foto bukti`}
                          style={{ marginLeft: 6, fontSize: 11.5, color: 'var(--text-3)', whiteSpace: 'nowrap' }}
                        >
                          📎 {fotoDari(o).length}
                        </span>
                      )}
                      {linkDari(o).length > 0 && (
                        <span
                          title={`${linkDari(o).length} link hasil pengerjaan`}
                          style={{ marginLeft: 6, fontSize: 11.5, color: 'var(--text-3)', whiteSpace: 'nowrap' }}
                        >
                          🔗 {linkDari(o).length}
                        </span>
                      )}
                      {o.reject_reason && <div className="sub" style={{ color: 'var(--red)' }}>Ditolak: {o.reject_reason}</div>}
                    </td>
                    <td><span className="row-avatar">{initials(o.requester_name)}</span>{o.requester_name}</td>
                    <td><span className="status-dot" style={{ background: STATUS_META[o.status]?.color }} />{STATUS_META[o.status]?.label}</td>
                    <td>
                      <div className="recap-actions" onClick={(e) => e.stopPropagation()}>
                        {o.status === 'diajukan' && bisaPutuskanMilik(o.requester_id) && (
                          <>
                            <button className="btn act" style={{ borderColor: 'var(--green)', color: 'var(--green)' }} onClick={() => decide(o, true)}>Setujui</button>
                            <button className="btn act" style={{ borderColor: 'var(--red)', color: 'var(--red)' }}
                              onClick={() => { setRejectReason(''); setRejectFor(o); }}>Tolak</button>
                          </>
                        )}
                        {o.status === 'diajukan' && o.requester_id === profile?.id && (
                          <button className="btn act" onClick={() => openEdit(o)}>Edit</button>
                        )}
                        {bisaBalikkan(o) && (
                          <button
                            className="btn act"
                            style={{ borderColor: 'var(--amber)', color: 'var(--amber)' }}
                            title="Batalkan ACC — kembalikan ke status Diajukan"
                            onClick={() => setBalikFor(o)}
                          >
                            ↺ Batal ACC
                          </button>
                        )}
                        {bolehHapus(o) && (
                          <button className="btn act" style={{ borderColor: 'var(--red)', color: 'var(--red)' }}
                            title={isSuper ? 'Hapus permanen (punya siapa pun)' : 'Hapus pengajuan ini'}
                            onClick={() => setConfirmDel(o)}>Hapus</button>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {bulanRekapOpsi.length > 0 && (
          <>
            <div className="section-title" style={{ marginTop: 28 }}>
              Rekap Jam (disetujui)
              <span className="sub" style={{ marginLeft: 8, fontWeight: 400, fontSize: 11.5 }}>
                klik kartu untuk melihat rincian pekerjaannya
              </span>
              {person !== 'all' && (
                <span className="sub" style={{ marginLeft: 8, fontWeight: 400 }}>
                  · {peopleOptions.find((p) => p.id === person)?.name || ''}
                </span>
              )}
            </div>

            {/* Deret bulan. Bentuknya meniru penyaring periode di Delta Portal:
                satu baris tombol pendek, bukan daftar yang memanjang ke bawah. */}
            <div className="team-filter" style={{ marginTop: 0, flexWrap: 'wrap', gap: 6 }}>
              {bulanRekapOpsi.map((b) => (
                <button
                  key={b.kunci}
                  className={`chip-btn ${bulanRekapAktif === b.kunci ? 'active' : ''}`}
                  onClick={() => { setRekapBulan(b.kunci); setOpenRekap(null); }}
                  title={`${labelBulan(b.kunci)} · ${jamTeksMenit(b.menit)}`}
                >
                  {labelBulan(b.kunci)}
                </button>
              ))}
              {bulanRekapOpsi.length > 1 && (
                <button
                  className={`chip-btn ${bulanRekapAktif === 'all' ? 'active' : ''}`}
                  onClick={() => { setRekapBulan('all'); setOpenRekap(null); }}
                  title="Gabungkan seluruh bulan"
                >
                  Semua bulan
                </button>
              )}
            </div>

            {/* Tiga angka ringkas, pola kartu KPI yang sudah dipakai di layar ini. */}
            <div className="kpi-row" style={{ marginTop: 10 }}>
              <div className="kpi">
                <div className="kpi-label">Periode</div>
                <div className="kpi-value" style={{ fontSize: 17 }}>
                  {bulanRekapAktif === 'all' ? 'Semua bulan' : labelBulan(bulanRekapAktif)}
                </div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Total jam disetujui</div>
                <div className="kpi-value" style={{ fontSize: 20 }}>
                  {jamTeksMenit(rekap.reduce((a, r) => a + r.menit, 0))}
                </div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Orang</div>
                <div className="kpi-value">{rekap.length}</div>
              </div>
            </div>

            {rekap.length === 0 ? (
              <p className="empty">Belum ada jam disetujui pada periode ini.</p>
            ) : (
              <>
                {/* Kartu berjajar, bukan tabel memanjang. Dengan 20 orang,
                    daftar satu kolom membuat layar harus digulir jauh hanya
                    untuk melihat siapa saja yang lembur bulan itu. */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(186px, 1fr))',
                    gap: 10, marginTop: 10,
                  }}
                >
                  {rekap.map((r) => {
                    const buka = openRekap === r.key;
                    return (
                      <button
                        key={r.key}
                        type="button"
                        onClick={() => setOpenRekap(buka ? null : r.key)}
                        title={buka ? 'Tutup rincian' : 'Lihat pekerjaan yang dikerjakan'}
                        style={{
                          textAlign: 'left', padding: '11px 13px', borderRadius: 10,
                          background: buka ? 'var(--accent-soft)' : 'var(--panel)',
                          border: `1px solid ${buka ? 'var(--accent)' : 'var(--border)'}`,
                          cursor: 'pointer', font: 'inherit', display: 'block', width: '100%',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                          <span className="row-avatar">{initials(r.name)}</span>
                          <b style={{
                            fontSize: 12.5, minWidth: 0, overflow: 'hidden',
                            textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          }}>
                            {r.name}
                          </b>
                        </div>
                        <div style={{
                          marginTop: 7, fontSize: 19, fontWeight: 800, lineHeight: 1.15,
                          color: buka ? 'var(--accent)' : 'var(--text)',
                        }}>
                          {jamTeksMenit(r.menit)}
                        </div>
                        <div className="sub" style={{ fontSize: 11, marginTop: 1 }}>
                          {r.count}× pengajuan
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Rincian dibuka SEKALI di bawah jajaran kartu, bukan di dalam
                    kartunya. Kalau dibuka di dalam kartu, satu kartu melar dan
                    seluruh baris grid ikut memanjang. */}
                {rekapBuka && (
                  <div
                    style={{
                      marginTop: 12, padding: '4px 16px 12px', borderRadius: 10,
                      background: 'var(--raised)', border: '1px solid var(--border)',
                    }}
                  >
                    <div style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                      gap: 10, padding: '10px 0 2px', flexWrap: 'wrap',
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className="row-avatar">{initials(rekapBuka.name)}</span>
                        <b style={{ fontSize: 13 }}>{rekapBuka.name}</b>
                        <span className="sub" style={{ fontSize: 11.5 }}>
                          {rekapBuka.count}× · {jamTeksMenit(rekapBuka.menit)}
                          {bulanRekapAktif === 'all' ? '' : ` · ${labelBulan(bulanRekapAktif)}`}
                        </span>
                      </div>
                      <button className="btn act" onClick={() => setOpenRekap(null)}>Tutup</button>
                    </div>
                    {rekapBuka.items.map((o) => (
                      <div
                        key={o.id}
                        style={{
                          display: 'flex', gap: 12, alignItems: 'flex-start',
                          padding: '9px 0', borderTop: '1px solid var(--border)',
                        }}
                      >
                        <div style={{ minWidth: 108, flexShrink: 0 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 700 }}>{fmtDate(o.work_date)}</div>
                          <div className="sub" style={{ fontSize: 11 }}>
                            {sesiLembur(o).map((s) => `${s.mulai}–${s.selesai}`).join(', ')}
                          </div>
                        </div>
                        <div style={{ minWidth: 54, flexShrink: 0, fontSize: 12.5, fontWeight: 700 }}>
                          {jamTeksMenit(menitLembur(o))}
                        </div>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 12.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                            {o.description}
                          </div>
                          <div className="sub" style={{ fontSize: 11, marginTop: 2 }}>
                            {namaProject(o)}
                            {o.approver_name ? ` · disetujui ${o.approver_name}` : ''}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </>
        )}

        <p className="cal-legend">
          Semua user boleh mengajukan · <b>lead masing-masing</b> yang menyetujui/menolak, mengikuti
          Bagan Tim di Kelola Akses — jadi tombol Setujui hanya muncul di pengajuan anggotamu sendiri ·
          rekap jam dihitung dari pengajuan yang disetujui. Jam diisi manual.
          Satu pengajuan boleh berisi sampai {MAKS_SESI_LEMBUR} blok jam terpisah (mis. 09.00–10.00, 14.00–17.00, 19.00–22.00) —
          durasinya dijumlah dari tiap blok, bukan dari jam pertama sampai jam terakhir.
        </p>
      </div>

      {detail && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setDetail(null)}>
          <div className="modal" style={{ maxWidth: 480 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: STATUS_META[detail.status]?.color }} />
                  Lembur · {STATUS_META[detail.status]?.label}
                </div>
                <div className="modal-title">{fmtDate(detail.work_date)}</div>
                <div className="modal-sub">
                  {jamTeksMenit(menitLembur(detail))}
                  {sesiLembur(detail).length > 1 ? ` · ${sesiLembur(detail).length} blok` : ''}
                  {' · '}{namaProject(detail)}
                </div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setDetail(null)}>✕</button>
            </div>
            <div style={{ padding: '16px 24px' }}>
              <div className="budget-detail-label">Blok jam</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 4 }}>
                {sesiLembur(detail).map((s, i) => (
                  <span
                    key={`${s.mulai}-${s.selesai}-${i}`}
                    style={{
                      display: 'inline-flex', alignItems: 'baseline', gap: 6,
                      padding: '4px 10px', borderRadius: 20, fontSize: 12.5, fontWeight: 600,
                      border: '1px solid var(--line)', background: 'var(--raised)',
                    }}
                  >
                    {s.mulai}–{s.selesai}
                    <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-3)' }}>
                      {jamTeksMenit(menitBlok(s.mulai, s.selesai))}
                    </span>
                  </span>
                ))}
              </div>

              <div className="budget-detail-label" style={{ marginTop: 16 }}>Yang dikerjakan</div>
              <p className="thread-detail" style={{ whiteSpace: 'pre-wrap' }}>{detail.description}</p>

              {/* Tautan ditaruh SEBELUM foto bukti: yang memutus biasanya ingin
                  melihat hasilnya dulu, foto cuma pelengkap. */}
              {linkDari(detail).length > 0 && (
                <>
                  <div className="budget-detail-label" style={{ marginTop: 16 }}>
                    Link hasil pengerjaan ({linkDari(detail).length})
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {linkDari(detail).map((l) => (
                      <a
                        key={l.url}
                        href={l.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          display: 'flex', alignItems: 'center', gap: 8,
                          padding: '7px 9px', borderRadius: 8, textDecoration: 'none',
                          border: '1px solid var(--line)', background: 'var(--raised)',
                          color: 'inherit',
                        }}
                      >
                        <span style={{ fontSize: 13, flexShrink: 0 }}>🔗</span>
                        <span style={{ minWidth: 0, flex: 1 }}>
                          <span style={{ display: 'block', fontSize: 12.5, fontWeight: 600, color: 'var(--accent)' }}>
                            {l.label || domainSingkat(l.url)} ↗
                          </span>
                          <span style={{
                            display: 'block', fontSize: 11, color: 'var(--text-3)',
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          }}>
                            {l.url}
                          </span>
                        </span>
                      </a>
                    ))}
                  </div>
                </>
              )}
              {fotoDari(detail).length > 0 && (
                <>
                  <div className="budget-detail-label" style={{ marginTop: 16 }}>
                    Foto bukti ({fotoDari(detail).length})
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {fotoDari(detail).map((p) => (
                      <div key={p.path} style={{ width: 150 }}>
                        {proofUrls[p.path] ? (
                          <img
                            src={proofUrls[p.path]}
                            alt={p.name}
                            title="Klik untuk memperbesar"
                            onClick={() => setFotoBesar(proofUrls[p.path])}
                            style={{
                              width: '100%', height: 110, objectFit: 'cover', cursor: 'zoom-in',
                              borderRadius: 8, border: '1px solid var(--line)', display: 'block',
                            }}
                          />
                        ) : (
                          <div className="notes-empty" style={{ height: 110, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            Memuat…
                          </div>
                        )}
                        <div className="hint" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {p.name}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <div className="budget-detail-label" style={{ marginTop: 16 }}>Riwayat</div>
              <div className="budget-trace">
                <div><b>Diajukan</b> oleh {detail.requester_name}</div>
                {detail.approver_name && <div><b>{detail.status === 'ditolak' ? 'Ditolak' : 'Disetujui'}</b> oleh {detail.approver_name}</div>}
                {detail.reject_reason && <div style={{ color: 'var(--red)' }}>Alasan: {detail.reject_reason}</div>}
              </div>
            </div>
            <div className="modal-foot">
              {detail.status === 'diajukan' && bisaPutuskanMilik(detail.requester_id) && (
                <>
                  <button className="btn" style={{ borderColor: 'var(--red)', color: 'var(--red)' }}
                    onClick={() => { setRejectReason(''); setRejectFor(detail); }}>Tolak</button>
                  <button className="btn primary" disabled={actBusy} onClick={() => decide(detail, true)}>✓ Setujui</button>
                </>
              )}
              {detail.status === 'diajukan' && detail.requester_id === profile?.id && (
                <button className="btn" onClick={() => openEdit(detail)}>✎ Edit</button>
              )}
              {bolehHapus(detail) && (
                <button className="btn" style={{ borderColor: 'var(--red)', color: 'var(--red)' }}
                  onClick={() => setConfirmDel(detail)}>Hapus</button>
              )}
              <div className="right">
                <button className="btn" onClick={() => setDetail(null)}>Tutup</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ---- Konfirmasi hapus (menggantikan window.confirm yang diblokir) ---- */}
      {confirmDel && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setConfirmDel(null)}>
          <div className="modal" style={{ maxWidth: 420 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: 'var(--red)' }} />
                  Hapus pengajuan
                </div>
                <div className="modal-title">{fmtDate(confirmDel.work_date)}</div>
                <div className="modal-sub">
                  {confirmDel.requester_name} ·{' '}
                  {sesiLembur(confirmDel).map((s) => `${s.mulai}–${s.selesai}`).join(', ')} ·{' '}
                  {jamTeksMenit(menitLembur(confirmDel))}
                </div>
              </div>
            </div>
            <div style={{ padding: '16px 24px' }}>
              <p className="thread-detail" style={{ whiteSpace: 'pre-wrap' }}>{confirmDel.description}</p>
              <p style={{ marginTop: 14, fontSize: 12.5, color: 'var(--red)' }}>
                Terhapus permanen — tidak bisa dikembalikan, termasuk riwayat persetujuannya.
              </p>
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" disabled={actBusy} onClick={() => setConfirmDel(null)}>Batal</button>
                <button className="btn" disabled={actBusy}
                  style={{ borderColor: 'var(--red)', color: 'var(--red)' }}
                  onClick={() => doDelete(confirmDel)}>
                  {actBusy ? 'Menghapus…' : 'Hapus permanen'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ---- Batalkan ACC: kembali ke Diajukan (superadmin, status Disetujui) ---- */}
      {balikFor && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && !actBusy && setBalikFor(null)}>
          <div className="modal" style={{ maxWidth: 440 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow"><span className="sq" style={{ background: 'var(--amber)' }} />Batalkan ACC</div>
                <div className="modal-title">Kembalikan ke status Diajukan?</div>
                <div className="modal-sub">
                  {fmtDate(balikFor.work_date)} · {balikFor.requester_name} ·{' '}
                  {jamTeksMenit(menitLembur(balikFor))}
                </div>
              </div>
              <button className="btn ghost modal-close" disabled={actBusy} onClick={() => setBalikFor(null)}>&#10005;</button>
            </div>
            <div style={{ padding: '16px 24px' }}>
              <p className="thread-detail">
                Catatan persetujuannya dihapus
                {balikFor.approver_name ? <> — <b>{balikFor.approver_name}</b> tidak lagi tercatat sebagai penyetuju</> : null}
                , dan pengajuan ini kembali masuk antrean persetujuan. Pengajunya diberi tahu lewat notifikasi.
              </p>
              <p className="hint" style={{ marginTop: 10 }}>
                Isi pengajuannya sendiri (jam, uraian, foto bukti, link) tidak berubah, dan pemiliknya
                bisa menyuntingnya lagi selama masih Diajukan. Pembatalan ini tercatat di Log Aktivitas.
              </p>
              <p className="hint" style={{ marginTop: 10, color: 'var(--amber)' }}>
                Jamnya keluar dari <b>Rekap Jam</b> sampai disetujui ulang. Kalau rekap periode ini
                sudah terlanjur dikirim, angkanya perlu dikirim ulang — Alpha tidak bisa menariknya kembali.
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

      {/* ---- Alasan menolak (menggantikan window.prompt yang diblokir) ---- */}
      {rejectFor && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setRejectFor(null)}>
          <div className="modal" style={{ maxWidth: 440 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: 'var(--red)' }} />
                  Tolak lembur
                </div>
                <div className="modal-title">{fmtDate(rejectFor.work_date)}</div>
                <div className="modal-sub">
                  {rejectFor.requester_name} · {jamTeksMenit(menitLembur(rejectFor))}
                </div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setRejectFor(null)}>✕</button>
            </div>
            <div style={{ padding: '18px 24px' }}>
              <div className="field">
                <label>Alasan menolak (opsional)</label>
                <textarea
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="mis. jam tidak sesuai catatan kehadiran"
                />
              </div>
              <p style={{ fontSize: 12, color: 'var(--text-3)' }}>
                Alasan ini ikut tersimpan dan terlihat oleh pemohon.
              </p>
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" disabled={actBusy} onClick={() => setRejectFor(null)}>Batal</button>
                <button className="btn" disabled={actBusy}
                  style={{ borderColor: 'var(--red)', color: 'var(--red)' }}
                  onClick={() => decide(rejectFor, false, rejectReason.trim() || null)}>
                  {actBusy ? 'Menyimpan…' : 'Tolak pengajuan'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}

      {open && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setOpen(false)}>
          <div className="modal" style={{ maxWidth: 460 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow"><span className="sq" style={{ background: 'var(--accent)' }} />Lembur</div>
                <div className="modal-title">{editId ? 'Edit Lembur' : 'Ajukan Lembur'}</div>
                <div className="modal-sub">{editId ? 'Perubahan hanya bisa selama status masih Diajukan.' : 'Isi manual. Setelah diajukan, manager akan menyetujui atau menolak.'}</div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setOpen(false)}>✕</button>
            </div>
            <div style={{ padding: '18px 24px' }}>
              <div className="field">
                <label>Tanggal</label>
                <input type="date" value={form.work_date} onChange={(e) => setForm({ ...form, work_date: e.target.value })} />
              </div>

              <div className="field">
                <label>
                  Blok jam kerja{' '}
                  <span style={{ color: 'var(--text-3)' }}>
                    (boleh terputus, maks {MAKS_SESI_LEMBUR})
                  </span>
                </label>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {form.sesi.map((s, i) => (
                    <div
                      key={i}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 6,
                        padding: '6px 8px', borderRadius: 8,
                        border: '1px solid var(--line)', background: 'var(--raised)',
                      }}
                    >
                      <span style={{
                        flexShrink: 0, width: 16, fontSize: 11, fontWeight: 700,
                        color: 'var(--text-3)', fontFamily: 'var(--mono)',
                      }}>{i + 1}</span>
                      <input
                        type="time"
                        value={s.mulai}
                        disabled={busy}
                        onChange={(e) => ubahBlok(i, { mulai: e.target.value })}
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <span style={{ flexShrink: 0, color: 'var(--text-3)' }}>–</span>
                      <input
                        type="time"
                        value={s.selesai}
                        disabled={busy}
                        onChange={(e) => ubahBlok(i, { selesai: e.target.value })}
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <span style={{
                        flexShrink: 0, minWidth: 52, textAlign: 'right',
                        fontSize: 12, fontWeight: 700,
                      }}>
                        {jamTeksMenit(menitBlok(s.mulai, s.selesai))}
                      </span>
                      <button
                        type="button"
                        className="btn act"
                        title={form.sesi.length > 1 ? 'Buang blok ini' : 'Minimal satu blok jam'}
                        disabled={busy || form.sesi.length <= 1}
                        onClick={() => buangBlok(i)}
                        style={{ padding: '0 6px', lineHeight: '18px', flexShrink: 0 }}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8 }}>
                  {form.sesi.length < MAKS_SESI_LEMBUR && (
                    <button type="button" className="btn" disabled={busy} onClick={tambahBlok}>
                      + Tambah blok jam
                    </button>
                  )}
                  <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="hint" style={{ margin: 0 }}>Total</span>
                    <div className="dur-pill">{jamTeksMenit(menitForm)}</div>
                  </div>
                </div>
                <div className="hint">
                  Untuk lembur yang terputus — mis. 09.00–10.00, lalu lanjut 14.00–17.00.
                  Durasi dijumlah per blok, bukan dari jam pertama sampai jam terakhir.
                </div>
              </div>

              <div className="field">
                <label>
                  Project terkait <span style={{ color: 'var(--text-3)' }}>(boleh lebih dari satu)</span>
                </label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                  {projects.map((p) => {
                    const dipilih = form.project_ids.includes(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`chip-btn ${dipilih ? 'active' : ''}`}
                        onClick={() => setForm({
                          ...form,
                          project_ids: dipilih
                            ? form.project_ids.filter((x) => x !== p.id)
                            : [...form.project_ids, p.id],
                        })}
                      >
                        {p.name}
                      </button>
                    );
                  })}
                </div>
                <div className="hint" style={form.project_ids.length ? undefined : { color: 'var(--amber)' }}>
                  {form.project_ids.length
                    ? `${form.project_ids.length} project dipilih`
                    : 'Wajib pilih minimal satu. Kalau bukan pekerjaan project manapun, pilih "Umum".'}
                </div>
              </div>

              <div className="field">
                <label>
                  Link hasil pengerjaan <span style={{ color: 'var(--text-3)' }}>(opsional, maks {MAKS_LINK_LEMBUR})</span>
                </label>

                {links.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
                    {links.map((l) => (
                      <div
                        key={l.url}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 8,
                          padding: '6px 8px', borderRadius: 8,
                          border: '1px solid var(--line)', background: 'var(--raised)',
                        }}
                      >
                        <span style={{ fontSize: 13, flexShrink: 0 }}>🔗</span>
                        <span style={{ minWidth: 0, flex: 1 }}>
                          <span style={{ display: 'block', fontSize: 12.5, fontWeight: 600 }}>
                            {l.label || domainSingkat(l.url)}
                          </span>
                          <span style={{
                            display: 'block', fontSize: 11, color: 'var(--text-3)',
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          }}>
                            {l.url}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="btn act"
                          title="Buang tautan ini"
                          style={{ padding: '0 6px', lineHeight: '18px', flexShrink: 0 }}
                          onClick={() => { setLinks(links.filter((x) => x.url !== l.url)); setError(''); }}
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {links.length < MAKS_LINK_LEMBUR && (
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      style={{ flex: 2, minWidth: 0 }}
                      value={linkBaru}
                      disabled={busy}
                      placeholder="kig-beta.vercel.app/dashboard"
                      onChange={(e) => setLinkBaru(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); tambahLink(); } }}
                    />
                    <input
                      style={{ flex: 1, minWidth: 0 }}
                      value={labelBaru}
                      disabled={busy}
                      placeholder="Nama (opsional)"
                      onChange={(e) => setLabelBaru(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); tambahLink(); } }}
                    />
                    <button type="button" className="btn" disabled={busy || !linkBaru.trim()} onClick={tambahLink}>
                      Tambah
                    </button>
                  </div>
                )}
                <div className="hint">
                  Tanpa https:// pun boleh — nanti ditambahkan sendiri. Berguna untuk
                  menunjukkan hasilnya: dashboard, dokumen, atau sheet yang dikerjakan.
                </div>
              </div>

              <div className="field">
                <label>
                  Foto bukti <span style={{ color: 'var(--text-3)' }}>(opsional)</span>
                </label>

                {(fotoLama.length > 0 || fileBaru.length > 0) && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                    {/* Foto yang sudah tersimpan. Dibuang dari daftar dulu;
                        file di storage baru benar-benar dihapus saat Simpan. */}
                    {fotoLama.map((p) => (
                      <div key={p.path} style={{ position: 'relative', width: 96 }}>
                        <div
                          style={{
                            height: 72, borderRadius: 8, border: '1px solid var(--line)',
                            background: 'var(--raised)', display: 'flex', alignItems: 'center',
                            justifyContent: 'center', fontSize: 20,
                          }}
                        >
                          🖼
                        </div>
                        <button
                          type="button"
                          className="btn act"
                          title="Buang foto ini"
                          onClick={() => {
                            setFotoLama(fotoLama.filter((x) => x.path !== p.path));
                            setFotoDibuang(fotoDibuang.concat([p]));
                            setError('');
                          }}
                          style={{ position: 'absolute', top: 2, right: 2, padding: '0 6px', lineHeight: '18px' }}
                        >
                          ✕
                        </button>
                        <div className="hint" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {p.name}
                        </div>
                      </div>
                    ))}

                    {/* Foto baru yang belum diunggah — dengan pratinjau asli. */}
                    {fileBaru.map((f, i) => (
                      <div key={`${f.name}-${i}`} style={{ position: 'relative', width: 96 }}>
                        {pratinjau[i] ? (
                          <img
                            src={pratinjau[i]}
                            alt={f.name}
                            style={{
                              width: '100%', height: 72, objectFit: 'cover', display: 'block',
                              borderRadius: 8, border: '1px solid var(--line)',
                            }}
                          />
                        ) : (
                          <div style={{ height: 72, borderRadius: 8, border: '1px solid var(--line)' }} />
                        )}
                        <button
                          type="button"
                          className="btn act"
                          title="Batalkan foto ini"
                          onClick={() => { setFileBaru(fileBaru.filter((_, j) => j !== i)); setError(''); }}
                          style={{ position: 'absolute', top: 2, right: 2, padding: '0 6px', lineHeight: '18px' }}
                        >
                          ✕
                        </button>
                        <div className="hint" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {f.name}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {sisaSlot > 0 && (
                  <input
                    type="file"
                    multiple
                    // image/* supaya di HP muncul pilihan Kamera maupun Galeri.
                    accept="image/png,image/jpeg,image/webp,image/*"
                    onChange={(e) => {
                      pilihFoto(e.target.files);
                      // Dikosongkan lagi supaya memilih file yang sama dua kali
                      // (mis. setelah dibatalkan) tetap memicu onChange.
                      e.target.value = '';
                    }}
                  />
                )}
                <div className="hint">
                  {sisaSlot > 0
                    ? `Boleh sekaligus beberapa · sisa ${sisaSlot} dari ${MAKS_FOTO_LEMBUR} foto · maks ${MAX_MB} MB per foto`
                    : `Sudah ${MAKS_FOTO_LEMBUR} foto — buang salah satu dulu kalau mau ganti`}
                </div>
              </div>
              <div className="field">
                <label>Apa saja yang dikerjakan</label>
                <textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="mis. Edit 5 reels REXONA, revisi caption, jadwalkan upload" />
              </div>
              {error && <p className="error-msg">{error}</p>}
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" onClick={() => setOpen(false)} disabled={busy}>Batal</button>
                <button className="btn primary" onClick={submit}
                  disabled={busy || !form.description.trim() || form.project_ids.length === 0}>
                  {busy ? 'Menyimpan…' : (editId ? 'Simpan perubahan' : 'Ajukan')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Foto diperbesar. Klik di mana saja untuk menutup. */}
      {fotoBesar && (
        <div
          onClick={() => setFotoBesar(null)}
          style={{
            position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(0,0,0,.8)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 24, cursor: 'zoom-out',
          }}
        >
          <img
            src={fotoBesar}
            alt="Foto bukti lembur"
            style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: 8 }}
          />
        </div>
      )}
    </>
  );
}