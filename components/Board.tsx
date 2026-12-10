'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import PilihCari from '@/components/PilihCari';
import { supabase } from '@/lib/supabase';
import {
  DIVISIONS, STATUSES,
  PLATFORMS, TEAM_LABEL, accountUrl, akunUntukProject, alamatTautanBoard, boleh, canCreateContent, canDeleteContent, canEditRow, initials, MAKS_BRIEF_TAUTAN, platformDef, statusDef, tagColor, targetableStatuses, timAkun, TUGAS,
  type Account, type ContentCategory, type ContentRow, type ContentStatus, type Division, type Profile, type Team, type TeamMember, type ContentNote, type ContentRequest, type Project,
} from '@/lib/types';

interface Props {
  profile: Profile | null;
  accounts: Account[];
  projects: Project[];
  projectFilter: string; // 'all' | project id
  /** Diisi saat orang mengklik kartu di Kalender Tayang — barisnya disorot. */
  bukaKontenId?: string | null;
  /**
   * Kiriman dari Laporan Kerja: daftar konten yang mau dilihat, beserta
   * keterangan asalnya untuk ditampilkan di chip.
   *
   * Sengaja daftar ID, BUKAN aturan penyaring. Laporan Kerja sudah menghitung
   * himpunannya sendiri (per orang, per status, sudah/belum tayang, lewat
   * deadline) — sebagian di antaranya tidak punya padanan di penyaring Board
   * sama sekali. Menerjemahkannya jadi aturan akan menghasilkan angka yang
   * berbeda dengan yang barusan diklik, dan itu justru bikin ragu.
   */
  sorotan?: { ids: string[]; label: string } | null;
  onTutupSorotan?: () => void;
  /** Dipanggil setelah sorotnya dipasang, supaya tidak menyorot lagi berulang. */
  onBukaSelesai?: () => void;
}

type Range = 'today' | 'yesterday' | 'week' | 'all';

const EMPTY_FORM = {
  title: '',
  project_id: '',
  account_id: '',
  category_id: '',
  status: 'drafting' as ContentStatus,
  pic_copywriter: '',
  pic_creative: '',
  pic_distribution: '',
  pic_ads: '',
  deadline: '',
  publish_date: '',
  platform: '',
  caption: '',
  hashtags: '',
  asset_url: '',
  post_url: '',
  visual_hook: '',
  potensi_fyp: false,
};

const isUrl = (s: string | null | undefined) => !!s && /^https?:\/\//i.test(s.trim());

const growRef = (el: HTMLTextAreaElement | null) => {
  if (el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight + 2, 340) + 'px';
  }
};

const autoGrow = (e: React.FormEvent<HTMLTextAreaElement>) => growRef(e.currentTarget);

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// **teks** -> <b>teks</b> (aman: semua HTML lain di-escape dulu)
const mdToHtml = (s: string) =>
  escapeHtml(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>');

// serialisasi balik contentEditable -> teks dengan **bold**
const htmlToMd = (node: Node): string => {
  let out = '';
  node.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      out += child.textContent || '';
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as HTMLElement;
      const tag = el.tagName;
      if (tag === 'B' || tag === 'STRONG') out += '**' + htmlToMd(el) + '**';
      else if (tag === 'BR') out += '\n';
      else if (tag === 'DIV' || tag === 'P') out += '\n' + htmlToMd(el);
      else out += htmlToMd(el);
    }
  });
  return out;
};

type ColKey = 'akun' | 'platform' | 'kategori' | 'status' | 'caption' | 'drive' | 'post' | 'ads' | 'pic' | 'tayang';

const TITLE_COL_W = 300;
/** Di HP kolom Konten menempel (sticky) — kalau tetap 300px, layar 560px habis
 *  dipakai kolom itu saja dan kolom lain cuma kelihatan sepotong. */
const TITLE_COL_W_MOBILE = 150;
/** Lebar kolom checkbox. Dipakai juga sebagai offset sticky di globals.css. */
const CHECK_COL_W = 38;

const COLUMNS: { key: ColKey; label: string; width: number }[] = [
  { key: 'akun', label: 'Akun', width: 175 },
  { key: 'platform', label: 'Platform', width: 140 },
  { key: 'kategori', label: 'Kategori', width: 155 },
  { key: 'status', label: 'Status', width: 160 },
  { key: 'caption', label: 'Caption', width: 100 },
  { key: 'drive', label: 'Link Drive', width: 210 },
  { key: 'post', label: 'Link Post', width: 230 },
  { key: 'ads', label: 'Kode Ads', width: 170 },
  { key: 'pic', label: 'PIC', width: 130 },
  { key: 'tayang', label: 'Tayang', width: 105 },
];

/**
 * Empat peran PIC dalam satu tempat.
 *
 * Copywriter & Content sama-sama tim Creative — bedanya cuma tugas: copywriter
 * menyusun briefnya, content yang menggarap materinya. Karena satu divisi,
 * warnanya sama; yang membedakan bentuknya (garis vs terisi).
 */
const divColor = (k: Division) => DIVISIONS.find((d) => d.key === k)?.color || 'var(--text-3)';

const PIC_SLOTS: {
  field: 'pic_copywriter' | 'pic_creative' | 'pic_distribution' | 'pic_ads';
  label: string;
  team: 'creative' | 'distribution' | 'ads';
  desc: string;
  solid: boolean;
}[] = [
  { field: 'pic_copywriter', label: 'PIC Copywriter', team: 'creative', desc: 'menyusun brief', solid: false },
  { field: 'pic_creative', label: 'PIC Content', team: 'creative', desc: 'menggarap materinya', solid: true },
  { field: 'pic_distribution', label: 'PIC Distribution', team: 'distribution', desc: 'menayangkan', solid: true },
  { field: 'pic_ads', label: 'PIC Ads', team: 'ads', desc: 'mengiklankan', solid: true },
];

/**
 * Tim mana saja yang boleh mengisi tiap slot PIC.
 *
 * Slot Creative juga menampung **VMT**, karena VMT ikut memproduksi konten —
 * trending topic di X dan postingan Threads. Tanpa ini, Rafa, Hanif, dan Alvira
 * (dipindah ke tim `vmt` pada 19 Agustus) hilang dari seluruh dropdown PIC.
 *
 * Tim `delta` sengaja tidak ditulis di sini karena berlaku untuk semua slot —
 * lihat `anggotaUntuk()` di bawah.
 */
const TIM_PENGISI: Record<string, Team[]> = {
  creative: ['creative', 'vmt'],
  distribution: ['distribution'],
  ads: ['ads'],
};

/**
 * Daftar orang yang boleh dipilih untuk satu slot PIC.
 *
 * `delta` adalah wildcard: muncul di keempat slot. Ini warisan dari masa
 * Delta jadi satu-satunya pengisi data. Kalau suatu saat wildcard-nya dicabut,
 * cukup hapus klausa `m.team === 'delta'` di sini — satu tempat, dua pemanggil.
 *
 * `?? [team]` menjaga kalau ada slot baru ditambahkan ke PIC_SLOTS tapi lupa
 * didaftarkan di TIM_PENGISI: perilakunya jatuh ke cocok-persis, bukan kosong.
 *
 * Anggota nonaktif disaring **di sini**, bukan saat memuat data — supaya nama
 * mereka tetap terbaca di konten lama yang sudah terlanjur memakai mereka.
 * Yang sudah terlanjur terpasang tetap ditawarkan, supaya kalau ada yang
 * membuka panel PIC konten lama, isian yang ada tidak terlihat kosong.
 */
/** Label opsi dropdown. Yang sudah dinonaktifkan diberi tanda supaya tidak
 *  dikira masih bertugas — muncul hanya kalau memang sudah terpasang. */
const labelAnggota = (m: TeamMember) => (m.is_active ? m.name : `${m.name} (nonaktif)`);

const anggotaUntuk = (members: TeamMember[], team: string, terpasang?: string | null) => {
  const boleh = TIM_PENGISI[team] ?? [team as Team];
  return members.filter(
    (m) =>
      (m.is_active || m.id === terpasang) &&
      (boleh.includes(m.team) || m.team === 'delta' || m.id === terpasang)
  );
};

/** Sel teks: satu baris, dipotong dengan elipsis — jangan pernah pecah per huruf. */
const CLIP: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

/** Judul disimpan dengan penanda **bold** — dibersihkan untuk tampilan tabel. */
const plainTitle = (s: string) => (s || '').replace(/\*\*/g, '').split('\n')[0].trim();

/**
 * Nomor brief yang ditulis di depan judul, sebagai ANGKA.
 *
 * Judul brief film memang bernomor: "**21. PERIH! Gak CUMA kehilangan suami",
 * "30. Bikin mewek!". Di project The Hole seluruh 80 kontennya begitu.
 *
 * Diambil sebagai angka, bukan diurut sebagai teks — kalau teks, "10" naik ke
 * atas "2", dan "**16." dianggap berbeda dari "16." cuma karena bintangnya.
 * Tanda di depan (bintang, pagar, strip, titik, spasi) dibuang lebih dulu.
 *
 * null = judulnya memang tidak bernomor.
 */
const nomorBrief = (judul: string): number | null => {
  const m = judulUntukUrut(judul).match(/^(\d{1,5})/);
  return m ? parseInt(m[1], 10) : null;
};

/** Urutan brief di dalam satu kelompok tanggal. */
type UrutBrief = 'asal' | 'nomorNaik' | 'nomorTurun' | 'abjadNaik' | 'abjadTurun';

/**
 * Pilihan urutan — satu daftar dipakai bersama oleh tulisan di tombol dan isi
 * menunya, supaya keduanya tidak mungkin berbeda kalau nanti ada yang ditambah.
 */
const URUT_PILIHAN: { key: UrutBrief; tombol: string; menu: string }[] = [
  { key: 'asal',       tombol: '⇅ Sort',       menu: 'Urutan asal (terbaru dulu)' },
  { key: 'nomorNaik',  tombol: '↑ Nomor 1→9',  menu: 'Nomor brief 1 → 9' },
  { key: 'nomorTurun', tombol: '↓ Nomor 9→1',  menu: 'Nomor brief 9 → 1' },
  { key: 'abjadNaik',  tombol: '↑ Judul A→Z',  menu: 'Judul A → Z' },
  { key: 'abjadTurun', tombol: '↓ Judul Z→A',  menu: 'Judul Z → A' },
];

/**
 * Judul yang sudah dibersihkan untuk dibandingkan secara abjad.
 *
 * Tanda hias di depan dibuang. Kalau tidak, "**Ali" dan "Ali" terpisah jauh
 * cuma karena bintangnya — bintang itu penanda tebal, bukan bagian judul.
 */
const judulUntukUrut = (judul: string): string =>
  plainTitle(judul).replace(/^[\s*#\-–—."']+/, '');

/**
 * Tanggal dalam zona waktu pengguna. Jangan pakai toISOString() untuk ini —
 * dia mengubah ke UTC, sehingga konten yang dibuat lewat tengah malam WIB
 * terbaca sebagai hari sebelumnya.
 */
const dayStr = (d: Date) => {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
};

const fmtDate = (iso: string | null) => {
  if (!iso) return '—';
  return new Date(iso + 'T00:00:00').toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
};

/** Kunci tanggal hari ini dalam bentuk YYYY-MM-DD menurut waktu setempat. */
const kunciHariIni = () => {
  const d = new Date();
  const b = (n: number) => (n < 10 ? '0' + n : String(n));
  return d.getFullYear() + '-' + b(d.getMonth() + 1) + '-' + b(d.getDate());
};

/** Judul kelompok: "Kamis, 21 Agustus 2026". */
const judulTanggal = (kunci: string) => {
  if (kunci === 'BELUM') return 'Belum dijadwalkan';
  const hariIni = kunciHariIni();
  const nama = new Date(kunci + 'T00:00:00').toLocaleDateString('id-ID', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  });
  if (kunci === hariIni) return 'Hari ini · ' + nama;
  return nama;
};

/**
 * Sel yang bisa diketik langsung. Uncontrolled + key mengikuti nilai server:
 * begitu data server berubah, sel di-remount dengan nilai terbaru — sekaligus
 * mengembalikan nilai lama otomatis kalau simpan gagal.
 */
function CellInput({
  value, disabled, placeholder, onSave, mono,
}: {
  value: string;
  disabled?: boolean;
  placeholder?: string;
  onSave: (v: string) => void;
  mono?: boolean;
}) {
  return (
    <input
      key={value}
      defaultValue={value}
      disabled={disabled}
      placeholder={disabled ? '—' : placeholder}
      title={disabled ? 'Tahap ini dikelola tim lain' : undefined}
      onBlur={(e) => {
        const v = e.target.value.trim();
        if (v !== value.trim()) onSave(v);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        else if (e.key === 'Escape') { e.currentTarget.value = value; e.currentTarget.blur(); }
      }}
      style={{
        width: '100%',
        minWidth: 0,
        background: disabled ? 'transparent' : 'var(--raised)',
        border: '1px solid ' + (disabled ? 'transparent' : 'var(--border)'),
        borderRadius: 7,
        padding: '5px 8px',
        font: 'inherit',
        fontSize: 12.5,
        fontFamily: mono ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : undefined,
        color: 'var(--text)',
        outline: 'none',
      }}
    />
  );
}

function CtxItem({ label, icon, onPick, danger, disabled }: {
  label: string;
  icon: React.ReactNode;
  onPick: () => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  const [hv, setHv] = useState(false);
  return (
    <button
      type="button"
      disabled={disabled}
      onMouseEnter={() => setHv(true)}
      onMouseLeave={() => setHv(false)}
      onClick={(e) => { e.stopPropagation(); onPick(); }}
      style={{
        display: 'flex', alignItems: 'center', gap: 9, width: '100%',
        textAlign: 'left', border: 'none', borderRadius: 7,
        padding: '8px 10px', font: 'inherit', fontSize: 13,
        background: hv && !disabled ? 'rgba(255,255,255,.06)' : 'transparent',
        color: disabled ? 'var(--text-3)' : danger ? 'var(--red)' : 'var(--text)',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        transition: 'background .12s',
      }}
    >
      <span style={{ display: 'flex', flexShrink: 0, opacity: 0.8 }}>{icon}</span>
      {label}
    </button>
  );
}

function SuggestChip({ label, color, onPick, active }: {
  label: string; color: string; onPick: () => void; active?: boolean;
}) {
  const [hv, setHv] = useState(false);
  const lit = active || hv;
  return (
    <button
      type="button"
      onMouseEnter={() => setHv(true)}
      onMouseLeave={() => setHv(false)}
      onClick={onPick}
      title={active ? 'Klik lagi untuk membatalkan' : undefined}
      style={{
        display: 'flex', alignItems: 'center', gap: 6,
        padding: '4px 10px',
        borderRadius: 999,
        border: '1px solid ' + (lit ? color : 'var(--border)'),
        background: active ? color + '2e' : hv ? color + '1f' : 'transparent',
        color: lit ? color : 'var(--text)',
        font: 'inherit', fontSize: 12,
        fontWeight: active ? 600 : 400,
        cursor: 'pointer',
        transition: 'background .12s, border-color .12s, color .12s',
      }}
    >
      <span style={{ width: 7, height: 7, borderRadius: 999, background: color, flexShrink: 0 }} />
      {label}
      {active && <span style={{ fontSize: 11, opacity: 0.8 }}>✕</span>}
    </button>
  );
}

function PicCell({ row, members, disabled, onSave }: {
  row: ContentRow;
  members: TeamMember[];
  disabled: boolean;
  onSave: (field: string, val: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const [pos, setPos] = useState<
    { top: number | null; bottom: number | null; left: number; maksT: number } | null
  >(null);
  const boxRef = useRef<HTMLDivElement | null>(null);

  const anggotaOf = (id: string | null) => members.find((m) => m.id === id) || null;
  const optionsFor = (team: string, terpasang: string | null) => anggotaUntuk(members, team, terpasang);
  // `aktif` dipakai untuk menandai PIC yang sudah dinonaktifkan — namanya tetap
  // ditampilkan (itu memang yang terjadi dulu), cuma diberi tanda supaya jelas.
  const filled = PIC_SLOTS
    .map((sl) => {
      const m = anggotaOf(row[sl.field]);
      return { sl, name: m ? m.name : null, aktif: m ? m.is_active : true };
    })
    .filter((x) => x.name);

  /** Menempelkan panel ke posisi tombol saat ini. */
  /**
   * Panelnya dipatok lewat `top` saat membuka ke bawah, dan lewat `bottom`
   * saat membalik ke atas.
   *
   * Cara lama menjepit `top` ke `window.innerHeight - 250` — 250 itu tebakan
   * tinggi panel. Kalau isinya lebih pendek, panelnya menutupi tombolnya
   * sendiri; kalau lebih panjang, bagian bawahnya tetap keluar layar.
   * Dengan `bottom`, tinggi isinya tidak perlu ditebak sama sekali.
   * Pola yang sama dipakai PilihCari.
   */
  const tempelkan = useCallback(() => {
    const r = boxRef.current ? boxRef.current.getBoundingClientRect() : null;
    if (!r) return;
    const bawah = window.innerHeight - r.bottom;
    const naik = bawah < 260 && r.top > bawah;
    setPos({
      top: naik ? null : r.bottom + 6,
      bottom: naik ? Math.max(8, window.innerHeight - r.top + 6) : null,
      left: Math.min(r.left, Math.max(8, window.innerWidth - 268)),
      maksT: Math.max(160, (naik ? r.top : bawah) - 14),
    });
  }, []);

  const openPanel = () => {
    tempelkan();
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    /**
     * Panelnya fixed, jadi ia harus diikutkan saat tabelnya digulir. Dulu
     * panelnya ditutup begitu ada gulir — gulir mendatar sedikit saja untuk
     * mencari kolomnya sudah membuat daftar PIC-nya hilang.
     */
    let raf = 0;
    const ikut = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        const r = boxRef.current ? boxRef.current.getBoundingClientRect() : null;
        if (!r || r.bottom < 0 || r.top > window.innerHeight) { setOpen(false); return; }
        tempelkan();
      });
    };
    window.addEventListener('scroll', ikut, true);
    window.addEventListener('resize', ikut);
    document.addEventListener('keydown', onKey);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      window.removeEventListener('scroll', ikut, true);
      window.removeEventListener('resize', ikut);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, tempelkan]);

  return (
    <div ref={boxRef}>
      <button
        type="button"
        onClick={openPanel}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        title={filled.length
          ? filled.map((x) => `${x.sl.label} (${x.sl.desc}): ${x.name}${x.aktif ? '' : ' — nonaktif'}`).join('\n')
          : 'Belum ada PIC — klik untuk menunjuk'}
        style={{
          width: '100%', display: 'flex', alignItems: 'center', gap: 4,
          background: hover ? 'var(--raised)' : 'transparent',
          border: '1px solid ' + (hover ? 'var(--border)' : 'transparent'),
          borderRadius: 8, padding: '4px 8px',
          font: 'inherit', fontSize: 12.5, textAlign: 'left',
          color: 'var(--text-3)', cursor: 'pointer',
          transition: 'background .15s, border-color .15s',
        }}
      >
        {filled.length === 0 ? (
          <span style={{ flex: 1 }}>—</span>
        ) : (
          <span style={{ flex: 1, display: 'flex', gap: 3 }}>
            {filled.map((x) => {
              const col = divColor(x.sl.team as Division);
              return (
                <span
                  key={x.sl.field}
                  style={{
                    width: 21, height: 21, borderRadius: 999,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    background: x.sl.solid ? `color-mix(in srgb, ${col} 22%, transparent)` : 'transparent',
                    border: '1px solid ' + col,
                    color: col, fontSize: 10.5, fontWeight: 700,
                    opacity: x.aktif ? 1 : 0.45,
                  }}
                >
                  {initials(x.name)}
                </span>
              );
            })}
          </span>
        )}
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
          style={{ opacity: hover ? 0.7 : 0.3, flexShrink: 0 }}>
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {open && pos && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 64 }}
            onMouseDown={() => setOpen(false)}
            onTouchStart={() => setOpen(false)}
          />
          <div
            style={{
              position: 'fixed', left: pos.left, width: 260, zIndex: 65,
              ...(pos.top !== null ? { top: pos.top } : { bottom: pos.bottom as number }),
              maxHeight: pos.maksT, overflowY: 'auto',
              background: 'var(--raised)', border: '1px solid var(--border)',
              borderRadius: 10, padding: '10px 12px',
              boxShadow: '0 14px 36px rgba(0,0,0,.55)',
            }}
          >
            {PIC_SLOTS.map((sl, i) => {
              const col = divColor(sl.team as Division);
              const newGroup = i === 0 || PIC_SLOTS[i - 1].team !== sl.team;
              return (
                <div key={sl.field} style={{ marginBottom: 9, marginTop: newGroup && i > 0 ? 12 : 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                    <span style={{
                      width: 7, height: 7, borderRadius: 999,
                      background: sl.solid ? col : 'transparent',
                      border: '1px solid ' + col,
                      flexShrink: 0,
                    }} />
                    <span className="modal-col-label" style={{ margin: 0 }}>{sl.label}</span>
                    <span className="sub" style={{ fontSize: 11 }}>· {sl.desc}</span>
                  </div>
                  <select
                    value={row[sl.field] || ''}
                    disabled={disabled}
                    onChange={(e) => onSave(sl.field, e.target.value || null)}
                    style={{ width: '100%' }}
                  >
                    <option value="">—</option>
                    {optionsFor(sl.team, row[sl.field]).map((m) => (
                      <option key={m.id} value={m.id}>{labelAnggota(m)}</option>
                    ))}
                  </select>
                </div>
              );
            })}
            {disabled && (
              <div className="hint" style={{ margin: 0 }}>Tahap ini dikelola tim lain.</div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export default function Board({ profile, accounts, projects, projectFilter, bukaKontenId, onBukaSelesai, sorotan, onTutupSorotan }: Props) {
  const [rows, setRows] = useState<ContentRow[]>([]);
  const [requests, setRequests] = useState<ContentRequest[]>([]);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [division, setDivision] = useState<Division>('semua');
  const [range, setRange] = useState<Range>('all');
  const [categories, setCategories] = useState<ContentCategory[]>([]);
  const [pickDate, setPickDate] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ContentRow | null>(null);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<ContentNote[]>([]);
  const [newNote, setNewNote] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [openNoteField, setOpenNoteField] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // ---- tampilan tabel ----
  const [search, setSearch] = useState('');
  const [onlyTodo, setOnlyTodo] = useState(false);
  const [onlyNoPic, setOnlyNoPic] = useState(false);
  const [hiddenCols, setHiddenCols] = useState<ColKey[]>([]);
  const [colMenu, setColMenu] = useState(false);
  const [searchFocus, setSearchFocus] = useState(false);
  const [searchPos, setSearchPos] = useState<{ top: number; left: number } | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  /** Breakpoint ini WAJIB sama dengan @media (max-width: 820px) di globals.css. */
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 820px)');
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  const titleColW = isMobile ? TITLE_COL_W_MOBILE : TITLE_COL_W;
  // ---- duplikat ke platform lain ----
  const [selected, setSelected] = useState<string[]>([]);
  /** Kelompokkan baris per Tanggal Tayang. Bisa dimatikan — kalau nanti ada
   *  pengurutan per kolom, kelompok tanggal jadi tidak berarti. */
  /** Baris yang sedang disorot setelah dibuka dari Kalender Tayang. */
  const [sorotId, setSorotId] = useState<string | null>(null);
  const [kelompokTgl, setKelompokTgl] = useState(true);
  /**
   * Urutan nomor brief. Dipakai DI DALAM tiap kelompok tanggal, bukan
   * menggantikannya — kalau seluruh daftar diurut nomor tanpa peduli tanggal,
   * brief tanggal 8, 9, dan 10 akan berbaur jadi satu dan justru lebih susah
   * dibaca daripada sekarang.
   */
  const [urutBrief, setUrutBrief] = useState<UrutBrief>('asal');
  const [urutMenu, setUrutMenu] = useState(false);
  /** Tanggal yang sedang dilipat. Kunci 'BELUM' untuk yang belum dijadwalkan. */
  const [tglTertutup, setTglTertutup] = useState<string[]>([]);
  const [dupRows, setDupRows] = useState<ContentRow[] | null>(null);
  const [dupTargets, setDupTargets] = useState<string[]>([]);
  const [dupBusy, setDupBusy] = useState(false);
  const [dupErr, setDupErr] = useState('');
  // Panel pilihan status untuk perubahan massal (muncul di atas bar 'N dipilih').
  const [bulkStatusOpen, setBulkStatusOpen] = useState(false);
  // ---- menu klik-kanan / tekan-tahan pada baris ----
  const [ctxMenu, setCtxMenu] = useState<{ row: ContentRow; x: number; y: number } | null>(null);
  /** Brief yang sedang dikonfirmasi untuk dipindah ke project lain. */
  const [pindahIds, setPindahIds] = useState<string[] | null>(null);
  const [pindahTujuan, setPindahTujuan] = useState('');
  const [pindahBusy, setPindahBusy] = useState(false);
  const longPress = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copiedRow, setCopiedRow] = useState<string | null>(null);
  const [toast, setToast] = useState('');
  // ---- tautan ke sekumpulan brief (untuk dicantumkan di lembur) ----
  const [tautanBusy, setTautanBusy] = useState(false);
  /** Ditampilkan hanya kalau clipboard ditolak browser — supaya alamatnya
   *  tetap bisa diblok dan disalin manual, bukan hilang begitu saja. */
  const [tautanManual, setTautanManual] = useState<{ url: string; jumlah: number } | null>(null);
  // Project konten yang sudah ada dikunci. Memindahkannya harus disengaja
  // (klik tombol dulu), supaya tidak bisa berpindah klien karena salah klik.
  const [movingProject, setMovingProject] = useState(false);

  /**
   * silent = true → muat ulang data TANPA menyalakan layar "Memuat…".
   * Dipakai setiap kali menyimpan perubahan: kalau tidak, seluruh tabel
   * diganti tulisan "Memuat…" sepersekian detik dan terlihat berkedip.
   */
  /**
   * Penarikan data yang GAGAL tidak boleh mengosongkan layar.
   *
   * Sampai 28 Sep 2026 baris di bawah berbunyi `setRows(c.data || [])`.
   * Waktu permintaan ditolak, `data` bernilai null — dan `|| []` menggantinya
   * dengan daftar kosong. Jadi satu kegagalan sekejap mengosongkan seluruh
   * papan, lintas project.
   *
   * Pemicunya ketahuan dari log Supabase: token akses punya masa berlaku, dan
   * permintaan yang sudah terlanjur terbang saat token diganti pulang membawa
   * 401. Dalam 24 jam tercatat 7 kali, mengenai `contents`, `projects`, dan
   * `accounts` — persis keluhan Fiko "tiba-tiba hilang semua all project,
   * ditunggu sebentar muncul lagi". Muncul lagi karena penarikan berikutnya
   * sudah memakai token baru.
   *
   * Sekarang: yang gagal DIABAIKAN (data lama dipertahankan), lalu dicoba
   * ulang otomatis. Layar tidak pernah kosong karena kegagalan.
   */
  const gagalMuat = useRef(0);
  const [muatBermasalah, setMuatBermasalah] = useState(false);
  const ulangRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadRef = useRef<((silent?: boolean) => void) | null>(null);
  useEffect(() => () => { if (ulangRef.current) clearTimeout(ulangRef.current); }, []);

  /**
   * Konten diambil DICICIL per potongan, bukan sekali tarik.
   *
   * 27 Nov 2026: Board mulai gagal memuat dan pil kuning muncul terus. Yang
   * diperiksa saat itu: `contents` berisi 3.023 baris, satu tarikan penuh
   * berukuran sekitar 3,6 MB JSON, dan server perlu ~900 ms hanya untuk
   * menghitungnya karena pengecekan hak akses dijalankan per baris. Satu
   * permintaan sebesar itu gampang putus di tengah jalan — dan kalau putus,
   * SELURUH papan ikut gagal.
   *
   * Yang TIDAK dipakai sebagai jalan keluar, beserta alasannya:
   *   - Membatasi ke "yang belum tayang" saja: cuma memangkas 3.023 jadi
   *     2.335, karena memang ada 2.089 konten yang benar-benar masih berjalan.
   *   - Memangkas kolom berat: caption hanya 10,5% dari muatannya.
   *   - Menyaring per project di server: Laporan Kerja dan notifikasi
   *     mengirim id konten yang bisa berasal dari project mana pun. Kalau
   *     barisnya tidak ikut dimuat, tautan itu jadi mati.
   *
   * Jadi isinya tetap lengkap, cuma diambil beberapa kali. Satu potongan
   * sekitar 1 MB — ukuran yang aman — dan kalau ada satu potongan gagal,
   * yang sudah masuk tetap dipakai.
   */
  const POTONG = 800;
  const [muatProgres, setMuatProgres] = useState<{ sudah: number; selesai: boolean } | null>(null);

  /* ------------------------------------------------------------------ *
   * LINGKUP MUATAN — meniru pola GME Shortcut: pilih bulan dulu, yang
   * dimuat hanya bulan itu.
   *
   * DUA SUMBU YANG TERPISAH, sengaja tidak dijadikan satu deret:
   *   `lingkup`    bulan mana yang diambil — 'YYYY-MM' atau 'SEMUA'
   *   `hanyaBelum` saringan "yang belum tayang saja", bekerja DI DALAM
   *                bulan yang sedang dipilih
   *
   * Versi pertama (v7) menggabungkan keduanya jadi satu deret, sehingga
   * menekan "Belum tayang" membatalkan pilihan bulan. Itu salah: orang
   * ingin melihat tumpukan BULAN TERTENTU, bukan tumpukan segala bulan.
   * Sekarang Okt + Belum tayang = 909, dan Semua + Belum tayang = 2.089.
   *
   * 'SEMUA' juga dipakai otomatis saat ada kiriman dari Laporan Kerja atau
   * notifikasi yang briefnya ternyata di luar bulan yang sedang dimuat.
   *
   * Dasarnya `publish_date`, bukan `created_at`, karena itu yang sudah
   * dipakai pengelompokan tanggal di papan ini. Diperiksa 27 Nov 2026:
   * SELURUH 3.023 konten punya publish_date, tidak ada yang kosong, jadi
   * tidak ada baris yang jatuh ke luar semua bulan.
   * ------------------------------------------------------------------ */
  const bulanKini = () => dayStr(new Date()).slice(0, 7);
  const BERJALAN = ['drafting', 'review', 'siap_upload', 'terjadwal', 'pelanggaran'];

  /** '2026-11' → '2026-12'. Dipakai sebagai batas atas yang eksklusif,
   *  supaya tidak perlu menghitung tanggal terakhir tiap bulan. */
  const bulanSetelah = (ym: string) => {
    const t = parseInt(ym.slice(0, 4), 10);
    const b = parseInt(ym.slice(5, 7), 10);
    return b === 12 ? `${t + 1}-01` : `${t}-${String(b + 1).padStart(2, '0')}`;
  };

  const [lingkup, setLingkup] = useState<string>(bulanKini());
  const [hanyaBelum, setHanyaBelum] = useState(false);

  /**
   * Sekali-sekali papan harus menarik SELURUH project walau pemilih project
   * sedang menyaring ke satu project — yaitu saat Laporan Kerja atau
   * notifikasi menunjuk brief yang project-nya lain. Tanpa pintu darurat ini,
   * tautan dari layar lain jadi mati begitu muatan disaring per project.
   *
   * Dinyalakan otomatis, dan padam sendiri begitu pengguna mengganti project.
   */
  const [abaikanProject, setAbaikanProject] = useState(false);
  useEffect(() => { setAbaikanProject(false); }, [projectFilter]);
  /** Daftar bulan + jumlahnya, untuk deret tombol. */
  const [daftarBulan, setDaftarBulan] = useState<{ kunci: string; jml: number; belum: number }[]>([]);
  const [jmlBelum, setJmlBelum] = useState(0);
  const [jmlSemua, setJmlSemua] = useState(0);

  /** Jumlah "belum tayang" pada lingkup yang sedang dipilih — dipakai untuk
   *  angka di tombol saringannya, supaya angkanya ikut bulan, bukan global. */
  const belumDiLingkup = useMemo(() => {
    if (lingkup === 'SEMUA') return jmlBelum;
    const b = daftarBulan.filter((x) => x.kunci === lingkup)[0];
    return b ? b.belum : 0;
  }, [lingkup, daftarBulan, jmlBelum]);

  /**
   * Indeks bulan — dihitung DI DATABASE lewat `indeks_bulan_konten()`.
   *
   * Versi pertama menarik dua kolom untuk seluruh baris lalu menghitungnya
   * di browser. Itu salah dan gejalanya menipu: PostgREST memotong setiap
   * permintaan tanpa `range` di 1.000 baris TANPA error, jadi angkanya
   * tampil rapi tapi cuma mewakili 1.000 baris tertua. Yang terlihat di
   * layar 27 Nov 2026: "Agu 285 + Sep 700 + Okt 15 = 1.000" persis, bulan
   * November hilang sama sekali, dan "Belum tayang (0)" padahal 2.089.
   *
   * Sekarang yang dikirim balik cuma satu baris per bulan. Fungsinya
   * SECURITY INVOKER, jadi hitungannya tetap tunduk pada RLS — tiap orang
   * melihat angka untuk project yang memang boleh dia lihat saja.
   */
  const muatIndeks = useCallback(async () => {
    // Ikut project yang sedang dipilih. Sebelum ini angkanya selalu global,
    // sehingga memilih OFFICE tetap menampilkan "Des 2026 (113)" padahal
    // OFFICE nol di Desember — orang menekan tombol itu lalu menemukan papan
    // kosong dan mengira aplikasinya rusak. Dilaporkan 9 Des 2026.
    const r = await supabase.rpc('indeks_bulan_konten_project', {
      p_project: projectFilter === 'all' ? null : projectFilter,
    });
    if (r.error || !r.data) return;
    const baris = (r.data as { bulan: string; jml: number; belum: number }[])
      .filter((x) => !!x.bulan)
      .sort((a, b) => b.bulan.localeCompare(a.bulan));
    let total = 0;
    let belum = 0;
    baris.forEach((x) => { total += Number(x.jml) || 0; belum += Number(x.belum) || 0; });
    setDaftarBulan(baris.map((x) => ({
      kunci: x.bulan, jml: Number(x.jml) || 0, belum: Number(x.belum) || 0,
    })));
    setJmlBelum(belum);
    setJmlSemua(total);
  }, [projectFilter]);

  /** Indeks ditarik ulang tiap kali project yang dipilih berganti. */
  useEffect(() => { muatIndeks(); }, [muatIndeks]);

  /**
   * Kalau bulan berjalan belum punya konten sama sekali, papan akan terbuka
   * kosong dan tombolnya pun tidak ada — terlihat seperti rusak. Begitu
   * indeksnya masuk, lingkupnya dipindah ke bulan terbaru yang benar-benar
   * ada isinya. Hanya berlaku untuk pilihan BAWAAN, bukan pilihan yang
   * sudah ditekan sendiri.
   */
  const bulanDisesuaikan = useRef(false);

  /**
   * Ganti project berarti daftar bulannya ikut berganti, jadi penyesuaian
   * harus dihidupkan lagi. Tanpa ini, memilih OFFICE sementara papan sedang
   * di Desember akan tetap diam di Desember — padahal OFFICE cuma punya isi
   * di September — dan papannya kosong tanpa penjelasan.
   */
  useEffect(() => { bulanDisesuaikan.current = false; }, [projectFilter]);

  useEffect(() => {
    if (bulanDisesuaikan.current) return;
    if (daftarBulan.length === 0) return;
    bulanDisesuaikan.current = true;
    if (lingkup === 'SEMUA') return;
    const ada = daftarBulan.filter((b) => b.kunci === lingkup).length > 0;
    if (!ada) setLingkup(daftarBulan[0].kunci);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [daftarBulan]);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    muatIndeks();
    const [m, rq, cc] = await Promise.all([
      // Sengaja memuat anggota nonaktif juga. Kalau disaring di sini, nama PIC
      // pada konten lama ikut hilang begitu orangnya dinonaktifkan — padahal
      // maksud tombol Nonaktif cuma menyembunyikannya dari pilihan, bukan
      // menghapus jejaknya. Penyaringan aktif/tidak dilakukan di anggotaUntuk().
      supabase.from('team_members').select('*').order('name'),
      supabase.from('content_requests').select('*').eq('status', 'pending').order('requested_date', { ascending: true }),
      supabase.from('content_categories').select('*').order('name'),
    ]);

    // --- konten, dicicil ---
    const kumpul: ContentRow[] = [];
    let mulai = 0;
    let gagalKonten = false;
    for (;;) {
      // Urut created_at, BUKAN updated_at: kalau pakai updated_at, baris yang
      // baru diketik langsung melompat ke atas dan bikin kacau saat input
      // massal. Urutan yang tetap juga WAJIB di sini — tanpa itu, potongan
      // kedua bisa mengulang baris yang sudah masuk di potongan pertama.
      let q = supabase.from('contents').select('*');
      // Disaring di SERVER, bukan di browser. Sebelum ini papan selalu
      // menarik semua project lalu membuang yang tidak dipilih di layar —
      // membuka OFFICE yang isinya 16 konten tetap menarik ribuan baris.
      if (!abaikanProject && projectFilter !== 'all') q = q.eq('project_id', projectFilter);
      if (lingkup !== 'SEMUA') {
        // Batas bawah inklusif, batas atas eksklusif — pola yang tidak
        // pernah salah hitung di bulan 28/30/31 hari.
        q = q.gte('publish_date', lingkup + '-01').lt('publish_date', bulanSetelah(lingkup) + '-01');
      }
      // Saringan kedua, ditumpuk DI ATAS pilihan bulan, bukan menggantikannya.
      if (hanyaBelum) q = q.in('status', BERJALAN);
      const r = await q
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(mulai, mulai + POTONG - 1);
      if (r.error || !r.data) { gagalKonten = true; break; }
      for (let i = 0; i < r.data.length; i++) kumpul.push(r.data[i] as ContentRow);
      setMuatProgres({ sudah: kumpul.length, selesai: false });
      if (r.data.length < POTONG) break;
      mulai += POTONG;
      // Pagar pengaman. Kalau suatu saat urutannya tidak stabil dan
      // potongannya tidak pernah habis, lebih baik berhenti daripada
      // memanggil server tanpa ujung.
      if (mulai > 50000) break;
    }
    // Potongan pertama gagal berarti tidak ada yang bisa dipakai; data lama
    // dipertahankan. Kalau sebagian sudah masuk, yang masuk itu dipakai —
    // lebih baik papan terisi separuh daripada kosong.
    //
    // `!gagalKonten` ikut diperiksa supaya bulan yang memang KOSONG tetap
    // bisa menampilkan papan kosong. Tanpa itu, pindah ke bulan tanpa isi
    // akan menyisakan baris bulan sebelumnya dan terlihat seperti filternya
    // tidak jalan.
    if (kumpul.length > 0 || !gagalKonten) setRows(kumpul);
    setMuatProgres({ sudah: kumpul.length, selesai: !gagalKonten });

    // `data` berisi [] kalau memang tidak ada isinya, dan null KALAU GAGAL —
    // jadi pemeriksaan ini membedakan "kosong beneran" dari "gagal ambil".
    if (m.data) setMembers(m.data as TeamMember[]);
    if (rq.data) setRequests(rq.data as ContentRequest[]);
    if (cc.data) setCategories(cc.data as ContentCategory[]);

    const gagal = !!(gagalKonten || m.error || rq.error || cc.error);
    if (gagal) {
      // Dua kali percobaan ulang, jeda 1,5 detik. Pembaruan token biasanya
      // rampung di bawah satu detik, jadi percobaan pertama hampir selalu
      // sudah berhasil. Dibatasi supaya kalau memang jaringannya putus,
      // Alpha tidak memanggil server terus-menerus.
      setMuatBermasalah(true);
      if (gagalMuat.current < 2) {
        gagalMuat.current += 1;
        if (ulangRef.current) clearTimeout(ulangRef.current);
        ulangRef.current = setTimeout(() => { if (loadRef.current) loadRef.current(true); }, 1500);
      }
    } else {
      gagalMuat.current = 0;
      setMuatBermasalah(false);
    }

    if (!silent) setLoading(false);
    // `lingkup` dan `hanyaBelum` WAJIB jadi dependensi: tanpa itu load()
    // yang dipanggil setelah ganti bulan atau menekan saringan masih
    // memakai nilai lama dan papannya tidak berubah sama sekali.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lingkup, hanyaBelum, projectFilter, abaikanProject]);

  loadRef.current = load;

  useEffect(() => { load(); }, [load]);

  // ==========================================================================
  // REALTIME
  // Board beda dengan modul lain: di sini orang SEDANG MENGETIK. Kalau data
  // ditarik ulang begitu saja saat modal edit terbuka, isian yang belum
  // disimpan bisa tertimpa dan hilang. Jadi refresh-nya "dibekukan" selama
  // pengguna berada di dalam modal / sedang menyimpan, lalu diserap sekali
  // begitu dia selesai.
  // ==========================================================================
  const bekuRef = useRef(false);       // true = jangan tarik data sekarang
  const tertundaRef = useRef(false);   // ada perubahan yang belum diserap
  const [adaPerubahan, setAdaPerubahan] = useState(false);

  const serapPerubahan = useCallback(() => {
    tertundaRef.current = false;
    setAdaPerubahan(false);
    load(true);
  }, [load]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const segarkan = () => {
      if (bekuRef.current) {
        tertundaRef.current = true;
        setAdaPerubahan(true);
        return;
      }
      if (timer) clearTimeout(timer);
      // 400 ms, bukan 250 ms seperti modul lain: perubahan massal di Board
      // sering datang beruntun (mis. ubah status 20 baris sekaligus), jadi
      // jeda sedikit lebih panjang menghemat satu-dua tarikan data.
      timer = setTimeout(() => { load(true); }, 400);
    };
    const ch = supabase
      .channel('board-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'contents' }, segarkan)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'content_requests' }, segarkan)
      .subscribe();
    return () => { if (timer) clearTimeout(timer); supabase.removeChannel(ch); };
  }, [load]);

  // Kategori milik project lain tidak berlaku — reset filter tiap ganti project,
  // supaya papan tidak tampak kosong karena filter yang tertinggal.

  const inRange = useCallback((r: ContentRow) => {
    // Dasar penyaringan = TANGGAL TAYANG yang diisi manual (publish_date).
    // Nilainya sudah berupa 'YYYY-MM-DD', jadi cukup dibandingkan apa adanya —
    // tidak perlu konversi waktu yang rawan geser sehari.
    const d = r.publish_date;
    if (pickDate) return d === pickDate;
    if (range === 'all') return true;
    // Belum diisi tanggal tayangnya → tidak masuk rentang mana pun.
    if (!d) return false;
    const today = dayStr(new Date());
    if (range === 'today') return d === today;
    if (range === 'yesterday') {
      const y = new Date(); y.setDate(y.getDate() - 1);
      return d === dayStr(y);
    }
    // 7 Hari = seminggu terakhir sampai hari ini (belum termasuk jadwal ke depan).
    const s7 = new Date(); s7.setDate(s7.getDate() - 6);
    return d >= dayStr(s7) && d <= today;
  }, [range, pickDate]);

  /** Peta id konten yang sedang disorot. Objek biasa, bukan Set — repo ini
   *  ber-target ES5 dan Set sudah beberapa kali bikin build gagal. */
  const petaSorotan = useMemo(() => {
    if (!sorotan) return null;
    const m: Record<string, true> = {};
    sorotan.ids.forEach((id) => { m[id] = true; });
    return m;
  }, [sorotan]);

  /**
   * Begitu ada kiriman dari Laporan, penyaring lain dikembalikan ke posisi
   * netral. Kalau tidak, orang mengklik angka 4 lalu melihat 0 baris karena
   * kebetulan tab Creative sedang aktif — dan mengira Alpha-nya rusak.
   */
  useEffect(() => {
    if (!sorotan) return;
    // Laporan Kerja mengirim id konten lintas bulan. Papan yang sedang
    // memuat satu bulan saja hampir pasti tidak memuat semuanya, jadi
    // lingkupnya dilebarkan dulu — kalau tidak, angka yang diklik di
    // Laporan Kerja menghasilkan papan yang isinya cuma sebagian.
    setLingkup('SEMUA');
    setHanyaBelum(false);     // kiriman bisa berisi konten yang sudah tayang
    setAbaikanProject(true);  // dan bisa berisi konten dari project lain
    setDivision('semua');
    setRange('all');
    setOnlyTodo(false);
    setOnlyNoPic(false);
    setSearch('');
    setPickDate('');
    setTglTertutup([]);
  }, [sorotan]);

  const activeDiv = DIVISIONS.find((d) => d.key === division)!;

  const accHandle = useCallback(
    (id: string | null) => accounts.find((a) => a.id === id)?.handle || '',
    [accounts]
  );

  /**
   * Membaca isi kotak cari jadi beberapa kelompok.
   *
   * Aturannya mengikuti kebiasaan orang, bukan logika mentah:
   *   - dalam satu kelompok  = ATAU  → "instagram tiktok" = IG atau TikTok
   *   - antar kelompok       = DAN   → "tiktok berita"    = TikTok dan Berita
   *
   * Sisanya (bukan nama platform/status/kategori) dicari sebagai teks bebas
   * di judul, akun, dan kode ads.
   */
  const query = useMemo(() => {
    const q = search.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!q) return null;
    let rest = ' ' + q + ' ';
    const pf: string[] = [];
    const st: string[] = [];
    const ct: string[] = [];

    const known = [
      ...PLATFORMS.map((p) => ({ label: p.label, bucket: pf, val: p.key })),
      ...STATUSES.map((x) => ({ label: x.label, bucket: st, val: x.key as string })),
      ...categories.map((c) => ({ label: c.name, bucket: ct, val: c.id })),
    ].sort((a, b) => b.label.length - a.label.length); // frasa terpanjang diambil dulu

    for (const item of known) {
      const needle = ' ' + item.label.toLowerCase() + ' ';
      while (rest.includes(needle)) {
        rest = rest.replace(needle, ' ');
        item.bucket.push(item.val);
      }
    }

    return { pf, st, ct, free: rest.trim().split(/\s+/).filter(Boolean) };
  }, [search, categories]);

  /**
   * Belum ada PIC sama sekali — keempat slotnya kosong.
   *
   * Sengaja "keempatnya", bukan "PIC untuk tahap sekarang". Terverifikasi
   * 3 September 2026: `pic_ads` kosong di SELURUH 333 konten, jadi aturan
   * per-tahap akan menandai hampir semua baris dan penyaringnya jadi
   * tidak berguna. Dengan aturan ini yang tersaring 35 baris — konten yang
   * memang belum dibagi ke siapa pun.
   */
  const tanpaPic = (r: ContentRow) =>
    !r.pic_copywriter && !r.pic_creative && !r.pic_distribution && !r.pic_ads;

  // Basis SEBELUM filter divisi — dipakai untuk menghitung angka di tiap tab.
  // Kalau dihitung dari hasil akhir, membuka tab Creative bikin semua tab lain
  // ikut menampilkan angka yang sama.
  const baseRows = useMemo(() => {
    return rows.filter((r) => {
      // Saat ada kiriman dari Laporan, HANYA daftar itu yang menentukan —
      // penyaring project dan tanggal dilewati. Himpunannya sudah disaring
      // di Laporan (periode + project), jadi menyaringnya dua kali malah
      // menghilangkan baris yang barusan ikut dihitung.
      if (petaSorotan) {
        if (!petaSorotan[r.id]) return false;
      } else {
        if (projectFilter !== 'all' && r.project_id !== projectFilter) return false;
        if (!inRange(r)) return false;
      }
      // "Perlu ditindak" = aset belum ada, atau sudah tayang tapi link post kosong
      // Pelanggaran selalu masuk 'Perlu ditindak' — itu justru yang paling
      // mendesak dibanding link drive yang belum diisi.
      if (onlyTodo && !(r.status === 'pelanggaran' || !r.asset_url || ((r.status === 'published' || r.status === 'diiklankan') && !r.post_url))) {
        return false;
      }
      if (onlyNoPic && !tanpaPic(r)) return false;
      if (query) {
        if (query.pf.length && !query.pf.includes(r.platform || '')) return false;
        if (query.st.length && !query.st.includes(r.status)) return false;
        if (query.ct.length && !query.ct.includes(r.category_id || '')) return false;
        if (query.free.length) {
          const hay = [plainTitle(r.title), accHandle(r.account_id), r.ads_code || '']
            .join(' ').toLowerCase();
          if (!query.free.every((t) => hay.includes(t))) return false;
        }
      }
      return true;
    });
  }, [rows, projectFilter, inRange, onlyTodo, onlyNoPic, query, accHandle, petaSorotan]);

  // Tab divisi dulu dikerjakan oleh kolom kanban — sekarang jadi filter baris.
  const filtered = useMemo(
    () => baseRows.filter((r) => activeDiv.statuses.includes(r.status)),
    [baseRows, activeDiv]
  );

  /**
   * Baris dikelompokkan per Tanggal Tayang.
   *
   * Dipilih tanggal tayang, bukan tanggal dibuat: yang dipakai tim untuk
   * bekerja adalah "hari ini harus tayang apa saja". Tanggal dibuat cuma
   * jejak administratif.
   *
   * Yang belum dijadwalkan ditaruh PALING ATAS, bukan paling bawah — justru
   * itu yang butuh perhatian, bukan yang sudah rapi terjadwal.
   */
  /**
   * Mengurutkan satu kumpulan baris menurut nomor briefnya.
   *
   * Yang judulnya tidak bernomor DITARUH DI BAWAH dengan urutan aslinya utuh —
   * bukan dibuang dan bukan diselipkan di antara yang bernomor. Kalau
   * diselipkan, orang mengira ada nomor yang bolong.
   */
  const urutkanBrief = useCallback((baris: ContentRow[]): ContentRow[] => {
    if (urutBrief === 'asal') return baris;
    // Peta indeks asal dipakai sebagai pemutus seri, supaya dua brief bernilai
    // sama tidak bertukar tempat tiap kali tabelnya digambar ulang.
    const asal: Record<string, number> = {};
    baris.forEach((r, i) => { asal[r.id] = i; });
    const mundur = urutBrief === 'nomorTurun' || urutBrief === 'abjadTurun';

    if (urutBrief === 'abjadNaik' || urutBrief === 'abjadTurun') {
      return baris.slice().sort((a, b) => {
        // localeCompare dengan numeric:true — supaya "Bab 2" tetap di atas
        // "Bab 10", dan sensitivity 'base' supaya HURUF BESAR tidak dianggap
        // kelompok tersendiri di atas huruf kecil.
        const c = judulUntukUrut(a.title).localeCompare(
          judulUntukUrut(b.title), 'id', { numeric: true, sensitivity: 'base' });
        if (c !== 0) return mundur ? -c : c;
        return asal[a.id] - asal[b.id];
      });
    }

    return baris.slice().sort((a, b) => {
      const na = nomorBrief(a.title);
      const nb = nomorBrief(b.title);
      // Judul tanpa nomor SELALU di bawah, baik urutan naik maupun turun —
      // dia bukan "nomor terkecil", dia memang tidak ikut penomoran.
      if (na === null && nb === null) return asal[a.id] - asal[b.id];
      if (na === null) return 1;
      if (nb === null) return -1;
      if (na !== nb) return mundur ? nb - na : na - nb;
      return asal[a.id] - asal[b.id];
    });
  }, [urutBrief]);

  const grupTanggal = useMemo(() => {
    if (!kelompokTgl) return null;
    const peta: Record<string, ContentRow[]> = {};
    const urut: string[] = [];
    for (const r of filtered) {
      const k = r.publish_date ? String(r.publish_date).slice(0, 10) : 'BELUM';
      if (!peta[k]) { peta[k] = []; urut.push(k); }
      peta[k].push(r);
    }
    urut.sort((a, b) => {
      if (a === 'BELUM') return -1;
      if (b === 'BELUM') return 1;
      return b.localeCompare(a);
    });
    // Pengurutan nomor dilakukan DI DALAM tiap tanggal — kelompoknya utuh,
    // isinya saja yang tertata.
    return urut.map((k) => ({ kunci: k, baris: urutkanBrief(peta[k]) }));
  }, [filtered, kelompokTgl, urutkanBrief]);

  /** Satu bentuk untuk dua mode, supaya bagian render tidak bercabang dua kali. */
  const daftarTampil = useMemo(
    () => grupTanggal || [{ kunci: '__semua__', baris: urutkanBrief(filtered) }],
    [grupTanggal, filtered, urutkanBrief]
  );

  const visibleRequests = useMemo(
    () => requests.filter((rq) => projectFilter === 'all' || rq.project_id === projectFilter),
    [requests, projectFilter]
  );

  const divCounts = useMemo(() => {
    const m: Record<Division, number> = { semua: baseRows.length, creative: 0, distribution: 0, ads: 0 };
    for (const r of baseRows) {
      const t = statusDef(r.status).ownerTeam;
      if (t === 'creative') m.creative++;
      else if (t === 'distribution') m.distribution++;
      else if (t === 'ads') m.ads++;
    }
    return m;
  }, [baseRows]);

  const accName = (id: string | null) => accounts.find((a) => a.id === id)?.handle || 'Akun belum ditentukan';
  const accOf = (id: string | null) => accounts.find((a) => a.id === id) || null;
  /**
   * Akun yang boleh dipilih untuk sebuah project.
   *
   * Dulu di sini ada `|| !a.project_id`, sehingga akun yang belum ditugaskan
   * ke project mana pun muncul di dropdown SEMUA project — padahal di Kelola
   * Akses dia tidak kelihatan sama sekali karena daftarnya disaring per
   * project. Akibatnya ada akun nyasar yang bisa dipilih siapa saja tapi tidak
   * bisa diurus siapa pun. Sekarang akun wajib punya project.
   *
   * Akun UNIVERSAL (mis. @sudutsinema_ yang mengangkat banyak judul film) ikut
   * ditawarkan lewat `akunUntukProject`, tapi tetap punya project asal — jadi
   * masih ada satu tempat yang jelas untuk mengurusnya.
   */
  const accountsOfProject = (projId: string) =>
    projId ? akunUntukProject(accounts, projects, projId) : accounts;
  const membersOf = (team: 'creative' | 'distribution' | 'ads', terpasang?: string | null) =>
    anggotaUntuk(members, team, terpasang);
  // Cerminan policy `contents_insert`. Sengaja lewat satu fungsi bersama di
  // lib/types.ts supaya layar dan database tidak pernah berbeda pendapat.
  const canCreate = canCreateContent(profile);

  const openCreate = () => {
    setEditing(null);
    setNotes([]);
    setNewNote('');
    setOpenNoteField(null);
    setCopied(false);
    setMovingProject(false);
    // Ikut project yang aktif di sidebar. Kalau sidebar 'Semua project',
    // JANGAN diisi otomatis — dulu jatuh ke projects[0] (project pertama
    // menurut abjad), yang diam-diam bisa memasukkan konten ke klien salah.
    setForm({
      ...EMPTY_FORM,
      project_id: projectFilter !== 'all' ? projectFilter : '',
      // Tanggal tayang diisi hari ini. Sebagian besar konten memang dibuat
      // untuk hari itu juga; yang dijadwalkan ke depan tinggal diganti.
      //
      // Dipakai kunciHariIni() — waktu setempat, BUKAN toISOString() yang
      // memakai UTC dan di Indonesia (UTC+7) bisa memundurkan tanggalnya
      // satu hari kalau modal dibuka sebelum pukul 07.00.
      publish_date: kunciHariIni(),
    });
    setError('');
    setModalOpen(true);
  };

  const loadNotes = async (contentId: string) => {
    const { data } = await supabase
      .from('content_notes')
      .select('*')
      .eq('content_id', contentId)
      .order('created_at', { ascending: true });
    setNotes((data as ContentNote[]) || []);
  };

  const addNote = async (field: string) => {
    if (!editing || !newNote.trim() || !profile) return;
    setNoteBusy(true);
    const { error: err } = await supabase.from('content_notes').insert({
      content_id: editing.id,
      author_id: profile.id,
      author_name: profile.full_name || profile.email,
      field,
      note: newNote.trim(),
    });
    setNoteBusy(false);
    if (!err) { setNewNote(''); loadNotes(editing.id); }
  };

  const deleteNote = async (n: ContentNote) => {
    if (!editing) return;
    await supabase.from('content_notes').delete().eq('id', n.id);
    loadNotes(editing.id);
  };

  const openEdit = (row: ContentRow) => {
    setEditing(row);
    setNotes([]);
    setNewNote('');
    setOpenNoteField(null);
    setCopied(false);
    setMovingProject(false);
    loadNotes(row.id);
    setForm({
      title: row.title,
      project_id: row.project_id || '',
      account_id: row.account_id || '',
      category_id: row.category_id || '',
      status: row.status,
      pic_copywriter: row.pic_copywriter || '',
      pic_creative: row.pic_creative || '',
      pic_distribution: row.pic_distribution || '',
      pic_ads: row.pic_ads || '',
      deadline: row.deadline || '',
      publish_date: row.publish_date || '',
      caption: row.caption || '',
      platform: row.platform || '',
      hashtags: row.hashtags || '',
      asset_url: row.asset_url || '',
      post_url: row.post_url || '',
      visual_hook: row.visual_hook || '',
      potensi_fyp: row.potensi_fyp,
    });
    setError('');
    setModalOpen(true);
  };

  /**
   * Dibuka dari Kalender Tayang.
   *
   * Kalender mengirim id konten lewat prop; begitu barisnya sudah ada di
   * daftar, brief-nya dibuka. `rows` memuat SELURUH konten (penyaringan
   * tanggal & project dilakukan di layar, bukan di query), jadi barisnya
   * pasti ketemu selama orangnya memang boleh melihatnya.
   *
   * Penyaring tanggal ikut dikembalikan ke "Semua" — kalau tidak, setelah
   * modalnya ditutup barisnya lenyap dari layar dan orang mengira kontennya
   * hilang.
   *
   * onBukaSelesai() dipanggil supaya prop-nya dikosongkan; tanpa itu brief
   * yang sama terbuka lagi setiap kali Board dirender ulang.
   */
  useEffect(() => {
    if (!bukaKontenId) return;
    const row = rows.find((r) => r.id === bukaKontenId);
    if (!row) {
      // Sejak papan dimuat per bulan, brief yang dituju notifikasi bisa saja
      // berada di luar bulan yang sedang terbuka. Lingkupnya dilebarkan ke
      // seluruh papan sekali, lalu effect ini jalan lagi begitu datanya masuk.
      // Tanpa ini, mengklik notifikasi konten lama tidak terjadi apa-apa.
      if (lingkup !== 'SEMUA') setLingkup('SEMUA');
      // Saringan "belum tayang" ikut dimatikan: brief yang dituju bisa saja
      // sudah tayang, dan kalau saringannya dibiarkan menyala dia tetap
      // tidak ketemu walau lingkupnya sudah dilebarkan.
      if (hanyaBelum) setHanyaBelum(false);
      // Begitu juga penyaringan project: brief yang dituju bisa milik
      // project lain daripada yang sedang dipilih di sidebar.
      if (!abaikanProject) setAbaikanProject(true);
      return;                       // tunggu load() selesai
    }

    // Penyaring tanggal dikembalikan ke "Semua" — kalau tidak, barisnya
    // tersaring keluar dan orang mengira kontennya tidak ada.
    setRange('all');
    // Kelompok tanggalnya dibuka kalau sedang dilipat.
    const kunciGrup = row.publish_date || 'BELUM';
    setTglTertutup((v) => v.filter((k) => k !== kunciGrup));
    setSorotId(row.id);
    onBukaSelesai?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bukaKontenId, rows]);

  /**
   * Gulirkan ke baris yang disorot, lalu padamkan sorotnya.
   *
   * Ditunda satu putaran render supaya barisnya sudah benar-benar ada di DOM
   * setelah penyaring tanggal dan lipatan kelompoknya dibereskan di atas.
   */
  useEffect(() => {
    if (!sorotId) return;
    const t1 = setTimeout(() => {
      const el = document.getElementById('baris-' + sorotId);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
    // Sorotnya padam sendiri. Kalau dibiarkan menyala terus, lama-lama
    // dikira penanda tetap seperti pelanggaran.
    const t2 = setTimeout(() => setSorotId(null), 6000);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [sorotId]);

  const readOnly = editing ? !canEditRow(profile, editing.status) : false;

  // ---- simpan satu sel di tabel ----
  const flashToast = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast(''), 2600);
  };

  /**
   * Perubahan langsung dipasang di layar DULU, baru dikirim ke database.
   * Sebelumnya setiap penyimpanan memanggil load() penuh — seluruh tabel
   * diganti tulisan "Memuat…" lalu digambar ulang, dan itulah kedipan yang
   * terasa tiap kali status diganti.
   * Kalau penyimpanan gagal, data ditarik ulang secara senyap sehingga
   * tampilan kembali ke keadaan sebenarnya.
   */
  const patchRow = async (row: ContentRow, patch: Record<string, unknown>, label: string) => {
    setRows((cur) => cur.map((r) => (r.id === row.id ? { ...r, ...(patch as Partial<ContentRow>) } : r)));
    const { error: err } = await supabase.from('contents').update(patch).eq('id', row.id);
    if (err) {
      flashToast(`Gagal menyimpan ${label} — cek wewenang tim kamu untuk tahap ini.`);
      load(true);
    } else {
      flashToast(`${label} tersimpan.`);
    }
  };

  /**
   * Ubah status banyak konten sekaligus.
   *
   * Baris yang tidak boleh disentuh oleh tim pengguna DILEWATI, bukan
   * membatalkan seluruh aksi — kalau satu baris ditolak lalu semuanya batal,
   * pengguna harus menebak-nebak baris mana yang bermasalah.
   * Jumlah yang dilewati dilaporkan di toast supaya tidak ada yang mengira
   * semuanya berhasil.
   */
  /* ---------------- pindah project ---------------- */

  /**
   * Brief yang sedang dipilih untuk dipindah, beserta hitungan apa saja yang
   * akan ikut dibersihkan. Dipakai modal konfirmasi supaya orangnya tahu
   * akibatnya SEBELUM menekan tombol, bukan sesudah.
   *
   * Kenapa ada yang dibersihkan: database TIDAK mengikat kategori maupun akun
   * ke project — itu cuma konvensi di layar. Jadi kalau project_id diganti
   * begitu saja, briefnya tetap menunjuk kategori milik project lama dan
   * kolom Kategori jadi kosong tanpa penjelasan.
   */
  const rencanaPindah = useMemo(() => {
    if (!pindahIds) return null;
    const isi = rows.filter((r) => pindahIds.indexOf(r.id) !== -1);
    const tujuan = projects.find((p) => p.id === pindahTujuan) || null;
    const asalIds: string[] = [];
    isi.forEach((r) => { if (r.project_id && asalIds.indexOf(r.project_id) === -1) asalIds.push(r.project_id); });
    const asalVertical: string[] = [];
    asalIds.forEach((id) => {
      const p = projects.find((x) => x.id === id);
      if (p && p.vertical && asalVertical.indexOf(p.vertical as string) === -1) asalVertical.push(p.vertical as string);
    });

    let katHilang = 0;
    let akunHilang = 0;
    if (tujuan) {
      const akunSah = akunUntukProject(accounts, projects, tujuan.id).map((a) => a.id);
      isi.forEach((r) => {
        if (r.category_id) {
          const k = categories.find((c) => c.id === r.category_id);
          if (!k || k.project_id !== tujuan.id) katHilang++;
        }
        if (r.account_id && akunSah.indexOf(r.account_id) === -1) akunHilang++;
      });
    }
    return { isi, tujuan, asalVertical, katHilang, akunHilang };
  }, [pindahIds, pindahTujuan, rows, projects, accounts, categories]);

  /**
   * Project yang boleh jadi tujuan.
   *
   * Dibatasi ke unit bisnis yang sama dengan brief asalnya. Akun media dan
   * kategori dua-duanya terikat unit; memindahkan brief KC ke project GME
   * akan menghasilkan baris yang akunnya tidak pernah bisa diisi, sekaligus
   * menembus dinding unit yang dijaga RLS di tempat lain.
   */
  const projectTujuan = useMemo(() => {
    const v = rencanaPindah?.asalVertical || [];
    return projects.filter((p) => {
      if (rencanaPindah && rencanaPindah.isi.length === 1 && p.id === rencanaPindah.isi[0].project_id) return false;
      if (v.length === 1) return (p.vertical as string) === v[0];
      return true;
    });
  }, [projects, rencanaPindah]);

  const applyPindahProject = async () => {
    if (!rencanaPindah || !rencanaPindah.tujuan) return;
    const tujuan = rencanaPindah.tujuan;
    const akunSah = akunUntukProject(accounts, projects, tujuan.id).map((a) => a.id);

    // Tiap baris bisa butuh pembersihan yang berbeda, jadi dikirim per baris,
    // bukan satu update .in() — kalau diseragamkan, brief yang akunnya masih
    // sah ikut kehilangan akunnya.
    const patch = rencanaPindah.isi.map((r) => {
      const k = r.category_id ? categories.find((c) => c.id === r.category_id) : null;
      return {
        id: r.id,
        project_id: tujuan.id,
        category_id: k && k.project_id === tujuan.id ? r.category_id : null,
        account_id: r.account_id && akunSah.indexOf(r.account_id) !== -1 ? r.account_id : null,
      };
    });

    setPindahBusy(true);
    const sebelum = rows;
    setRows((cur) => cur.map((r) => {
      const p = patch.find((x) => x.id === r.id);
      return p ? { ...r, project_id: p.project_id, category_id: p.category_id, account_id: p.account_id } : r;
    }));

    let gagal = 0;
    for (const p of patch) {
      const { data, error: err } = await supabase.from('contents')
        .update({ project_id: p.project_id, category_id: p.category_id, account_id: p.account_id })
        .eq('id', p.id).select('id');
      // RLS yang menolak lewat USING tidak memunculkan error, hanya 0 baris.
      if (err || !data || data.length === 0) gagal++;
    }
    setPindahBusy(false);

    if (gagal) {
      setRows(sebelum);
      flashToast(
        gagal === patch.length
          ? 'Tidak ada yang dipindah — wewenangmu tidak mencukupi, atau project tujuannya di luar jangkauanmu.'
          : `${gagal} dari ${patch.length} brief gagal dipindah — semuanya dikembalikan.`,
      );
      load(true);
      setPindahIds(null);
      return;
    }

    const catatan: string[] = [];
    if (rencanaPindah.katHilang) catatan.push(`${rencanaPindah.katHilang} kategori dikosongkan`);
    if (rencanaPindah.akunHilang) catatan.push(`${rencanaPindah.akunHilang} akun dikosongkan`);
    flashToast(
      `${patch.length} brief pindah ke ${tujuan.name}`
      + (catatan.length ? ` — ${catatan.join(', ')}.` : '.'),
    );
    setPindahIds(null);
    setSelected([]);
    load(true);
  };

  const applyBulkStatus = async (target: ContentStatus) => {
    const chosen = rows.filter((r) => selected.includes(r.id));
    const boleh: ContentRow[] = [];
    let takBerwenang = 0;
    let tanpaTanggal = 0;

    for (const r of chosen) {
      if (r.status === target) continue;
      if (!canEditRow(profile, r.status) || !targetableStatuses(profile, r.status).includes(target)) {
        takBerwenang++;
        continue;
      }
      // Aturan yang sama dengan perpindahan satuan — jangan sampai jalur
      // massal jadi celah untuk melewati validasi.
      if (target === 'terjadwal' && !r.publish_date) {
        tanpaTanggal++;
        continue;
      }
      boleh.push(r);
    }

    setBulkStatusOpen(false);

    if (!boleh.length) {
      const sebab: string[] = [];
      if (takBerwenang) sebab.push(`${takBerwenang} di luar wewenang tim kamu`);
      if (tanpaTanggal) sebab.push(`${tanpaTanggal} belum ada Tanggal tayang`);
      flashToast(sebab.length ? `Tidak ada yang dipindah — ${sebab.join(', ')}.` : 'Semua sudah berstatus itu.');
      return;
    }

    const ids = boleh.map((r) => r.id);
    setRows((cur) => cur.map((r) => (ids.includes(r.id) ? { ...r, status: target } : r)));

    const { error: err } = await supabase.from('contents').update({ status: target }).in('id', ids);
    if (err) {
      flashToast('Gagal menyimpan perubahan massal — data dikembalikan.');
      load(true);
      return;
    }

    const dilewati = takBerwenang + tanpaTanggal;
    flashToast(
      `${ids.length} konten → ${statusDef(target).label}` +
      (dilewati ? ` · ${dilewati} dilewati` : '') + '.',
    );
    setSelected([]);
  };

  const moveStatusInline = async (row: ContentRow, target: ContentStatus) => {
    if (target === row.status) return;
    if (target === 'terjadwal' && !row.publish_date) {
      flashToast('Isi Tanggal tayang dulu sebelum menjadwalkan.');
      load(true);
      return;
    }
    await patchRow(row, { status: target }, 'Status');
  };

  const copyRowCaption = async (row: ContentRow) => {
    const text = [(row.caption || '').trim(), (row.hashtags || '').trim()].filter(Boolean).join('\n\n');
    if (!text) { flashToast('Caption & hashtag masih kosong.'); return; }
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch { ok = false; }
    }
    if (ok) {
      setCopiedRow(row.id);
      window.setTimeout(() => setCopiedRow((c) => (c === row.id ? null : c)), 1600);
    } else {
      flashToast('Browser menolak akses clipboard — buka kartunya lalu salin manual.');
    }
  };

  /* ---------------- tautan ke sekumpulan brief ---------------- */

  /** Menyalin teks apa adanya. Jalur cadangan sama dengan copyRowCaption:
   *  sebagian browser memblokir Clipboard API di luar gestur langsung. */
  const salinTeks = async (teks: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(teks);
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = teks;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch { return false; }
    }
  };

  /**
   * Nama bawaan sebuah tautan — yang nanti tampil di chip Board saat dibuka.
   *
   * Sengaja tidak menanyakan apa pun ke orangnya: alurnya harus tetap tiga
   * langkah (centang → klik kanan → tempel). Kalau semua briefnya dari satu
   * akun, nama akunnya dipakai karena itu keterangan paling berguna; kalau
   * campur, tanggal pembuatannya yang dipakai.
   */
  const labelTautan = (ids: string[]): string => {
    const inti = `${ids.length} brief`;
    const akunIds: string[] = [];
    rows.forEach((r) => {
      if (ids.indexOf(r.id) === -1) return;
      if (r.account_id && akunIds.indexOf(r.account_id) === -1) akunIds.push(r.account_id);
    });
    if (akunIds.length === 1) {
      const nama = accounts.find((a) => a.id === akunIds[0])?.handle || '';
      if (nama) return `${inti} · ${nama}`.slice(0, 80);
    }
    const tgl = new Date().toLocaleDateString('id-ID', {
      day: 'numeric', month: 'short', year: 'numeric',
    });
    return `${inti} · ${tgl}`.slice(0, 80);
  };

  /**
   * Membuat satu tautan pendek berisi daftar brief, lalu menyalinnya.
   *
   * Barisnya hanya menyimpan id. Siapa pun yang membuka tautannya tetap
   * disaring RLS `contents` — brief di luar unitnya tidak akan muncul, dan
   * itu memang yang diinginkan.
   */
  const buatTautan = async (ids: string[]) => {
    if (tautanBusy) return;
    if (!profile) { flashToast('Sesi belum siap — muat ulang halamannya.'); return; }
    if (ids.length === 0) return;
    if (ids.length > MAKS_BRIEF_TAUTAN) {
      flashToast(`Maksimal ${MAKS_BRIEF_TAUTAN} brief dalam satu tautan.`);
      return;
    }
    setTautanBusy(true);
    const { data, error: errT } = await supabase
      .from('board_links')
      .insert({ content_ids: ids, label: labelTautan(ids), created_by: profile.id })
      .select('kode')
      .single();
    setTautanBusy(false);
    if (errT || !data) {
      flashToast('Gagal membuat tautan — coba lagi sebentar lagi.');
      return;
    }
    const url = alamatTautanBoard(data.kode as string);
    const ok = await salinTeks(url);
    if (ok) {
      flashToast(`Tautan ${ids.length} brief tersalin — tinggal tempel di kolom link lembur.`);
    } else {
      setTautanManual({ url, jumlah: ids.length });
    }
  };

  // Menu konteks ditutup oleh klik di luar, scroll, resize, atau Escape.
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    // Penutupan lewat klik ditangani oleh lapisan backdrop, BUKAN listener
    // document: listener mousedown menutup menu sebelum event 'click' sempat
    // terpicu, sehingga tombolnya hilang dari DOM dan aksinya tidak pernah jalan.
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    document.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  const openCtx = (row: ContentRow, x: number, y: number) => {
    // Lebarnya tetap, jadi aman dijepit di sini. TINGGINYA TIDAK dijepit di
    // sini: jumlah item menu berubah menurut wewenang dan isi barisnya
    // (Hapus hanya untuk yang berwenang, Pindah project hanya untuk pemegang
    // konten_pindah_bebas), jadi angka tetap apa pun pasti meleset —
    // dan setiap item baru membuatnya makin meleset.
    // Penjepitan tegaknya dikerjakan setelah menu benar-benar terukur,
    // lewat ref di elemen menunya.
    const w = 232;
    const left = Math.min(x, Math.max(8, window.innerWidth - w - 8));
    setCtxMenu({ row, x: left, y });
  };

  const startLongPress = (row: ContentRow, e: React.TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    const { clientX, clientY } = t;
    if (longPress.current) clearTimeout(longPress.current);
    longPress.current = setTimeout(() => openCtx(row, clientX, clientY), 500);
  };

  const cancelLongPress = () => {
    if (longPress.current) { clearTimeout(longPress.current); longPress.current = null; }
  };

  // Chip berlaku sebagai saklar: klik = tambah, klik lagi = hapus.
  const termActive = (term: string) => {
    const cur = ' ' + search.trim().toLowerCase().replace(/\s+/g, ' ') + ' ';
    return cur.includes(' ' + term.trim().toLowerCase() + ' ');
  };

  const toggleTerm = (term: string) => {
    const t = term.trim().toLowerCase();
    const cur = ' ' + search.trim().toLowerCase().replace(/\s+/g, ' ') + ' ';
    if (cur.includes(' ' + t + ' ')) {
      setSearch(cur.replace(' ' + t + ' ', ' ').trim());
    } else {
      setSearch((search.trim() + ' ' + t).trim());
    }
  };

  const newGroupId = () => {
    try {
      if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    } catch { /* lanjut ke cadangan */ }
    // Cadangan untuk browser/konteks tanpa crypto.randomUUID
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
      const r = Math.floor(Math.random() * 16);
      const v = ch === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  };

  const openDup = (rows_: ContentRow[]) => {
    if (!rows_.length) return;
    setDupErr('');
    setDupTargets([]);
    setDupRows(rows_);
  };

  const runDuplicate = async () => {
    if (!dupRows || !profile || dupTargets.length === 0) return;
    setDupBusy(true);
    setDupErr('');

    const payloads: Record<string, unknown>[] = [];
    const groupPatch: { id: string; gid: string }[] = [];
    let skipped = 0;

    for (const row of dupRows) {
      // Tiap konten asal punya kelompoknya sendiri; salinannya ikut kelompok itu.
      const gid = row.group_id || newGroupId();
      if (!row.group_id) groupPatch.push({ id: row.id, gid });

      for (const pf of dupTargets) {
        // Lewati kalau konten itu memang sudah ada di platform tersebut.
        if (row.platform === pf) { skipped++; continue; }
        payloads.push({
          title: row.title,
          project_id: row.project_id,
          account_id: row.account_id,
          category_id: row.category_id,
          status: row.status,
          publish_date: row.publish_date,
          caption: row.caption,
          hashtags: row.hashtags,
          visual_hook: row.visual_hook,
          asset_url: row.asset_url,
          pic_copywriter: row.pic_copywriter,
      pic_creative: row.pic_creative,
          pic_distribution: row.pic_distribution,
          pic_ads: row.pic_ads,
          potensi_fyp: row.potensi_fyp,
          platform: pf,
          group_id: gid,
          created_by: profile.id,
          // post_url & ads_code SENGAJA tidak disalin — keduanya khas per tayangan.
        });
      }
    }

    if (payloads.length === 0) {
      setDupBusy(false);
      setDupErr('Semua konten terpilih sudah ada di platform tersebut.');
      return;
    }

    const { error: insErr } = await supabase.from('contents').insert(payloads);
    if (insErr) {
      setDupBusy(false);
      setDupErr('Gagal menduplikat — cek wewenang tim kamu untuk tahap ini.');
      return;
    }
    for (const g of groupPatch) {
      await supabase.from('contents').update({ group_id: g.gid }).eq('id', g.id);
    }

    setDupBusy(false);
    setDupRows(null);
    setSelected([]);
    flashToast(
      `${payloads.length} salinan dibuat${skipped ? ` · ${skipped} dilewati (sudah ada di platform itu)` : ''}.`
    );
    load(true);
  };

  const needsAction = (r: ContentRow) =>
    !r.asset_url || ((r.status === 'published' || r.status === 'diiklankan') && !r.post_url);

  const todoCount = useMemo(() => filtered.filter(needsAction).length, [filtered]);
  const noPicCount = useMemo(() => filtered.filter(tanpaPic).length, [filtered]);

  // Pilihan dibersihkan tiap kali daftar berubah, supaya tidak ada aksi
  // massal yang mengenai baris di luar layar.
  useEffect(() => { setSelected([]); }, [projectFilter, division, search, range, pickDate, onlyTodo, onlyNoPic]);

  const toggleSel = (id: string) =>
    setSelected((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]));

  const shownCols = COLUMNS.filter((c) => !hiddenCols.includes(c.key));
  // Dengan tableLayout 'fixed', lebar total harus dihitung sendiri supaya
  // scroll mendatarnya pas — tidak ada kolom yang terhimpit.
  const tableWidth = CHECK_COL_W + titleColW + shownCols.reduce((a, c) => a + c.width, 0);
  const toggleCol = (k: ColKey) =>
    setHiddenCols((h) => (h.includes(k) ? h.filter((x) => x !== k) : [...h, k]));

  const catsForRow = (row: ContentRow) =>
    categories.filter((c) => c.project_id === row.project_id && (c.is_active || c.id === row.category_id));

  const th = (label: string, width?: number) => (
    <th
      key={label}
      style={{
        width, minWidth: width, maxWidth: width,
        position: 'sticky', top: 0, background: 'var(--raised)', zIndex: 2,
        whiteSpace: 'nowrap',
      }}
    >
      {label}
    </th>
  );

  // ---- Caption + Hashtag siap salin -------------------------------------
  // Digabung otomatis: caption dulu, satu baris kosong, lalu hashtag.
  const combinedCaption = useMemo(() => {
    const cap = (form.caption || '').trim();
    const tags = (form.hashtags || '').trim();
    return [cap, tags].filter(Boolean).join('\n\n');
  }, [form.caption, form.hashtags]);

  const combinedRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { growRef(combinedRef.current); }, [combinedCaption, modalOpen]);

  const copyCombined = async () => {
    if (!combinedCaption) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(combinedCaption);
      ok = true;
    } catch {
      // Fallback untuk browser/konteks yang memblokir Clipboard API
      try {
        const ta = document.createElement('textarea');
        ta.value = combinedCaption;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch { ok = false; }
    }
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      setError('Browser menolak akses clipboard. Blok teksnya lalu salin manual (Ctrl+C).');
    }
  };
  // ----------------------------------------------------------------------

  const save = async () => {
    if (!form.title.trim()) { setError('Hook / brief konten wajib diisi.'); return; }
    // Project wajib: konten tanpa project lolos tembok unit (can_see_project
    // meloloskan project_id NULL), jadi bisa terbaca lintas unit bisnis.
    if (!form.project_id) { setError('Pilih project dulu — konten tanpa project bisa terbaca lintas unit.'); return; }
    setSaving(true); setError('');
    const payload = {
      title: form.title.trim(),
      project_id: form.project_id || null,
      account_id: form.account_id || null,
      category_id: form.category_id || null,
      pic_copywriter: form.pic_copywriter || null,
      pic_creative: form.pic_creative || null,
      pic_distribution: form.pic_distribution || null,
      pic_ads: form.pic_ads || null,
      deadline: form.deadline || null,
      publish_date: form.publish_date || null,
      caption: form.caption.trim() || null,
      platform: form.platform || null,
      hashtags: form.hashtags.trim() || null,
      asset_url: form.asset_url.trim() || null,
      post_url: form.post_url.trim() || null,
      visual_hook: form.visual_hook.trim() || null,
      potensi_fyp: form.potensi_fyp,
    };
    let err = null;
    if (editing) {
      const res = await supabase.from('contents').update(payload).eq('id', editing.id);
      err = res.error;
    } else {
      const res = await supabase.from('contents').insert({ ...payload, status: 'drafting' as ContentStatus, created_by: profile?.id || null });
      err = res.error;
    }
    setSaving(false);
    if (err) { setError('Gagal menyimpan. Cek wewenang tim kamu untuk tahap ini.'); return; }
    setModalOpen(false);
    load(true);
  };

  // Dulu "manager mana pun". Itu lebih longgar daripada database, jadi tombolnya
  // muncul untuk Finance/HRD lalu ditolak diam-diam. Sekarang bertanya ke
  // matriks, sumber yang sama dengan RLS.
  const canAcc = boleh(profile, TUGAS.kontenPindahBebas);
  const canTolakRequest = boleh(profile, TUGAS.requestUbah);

  // 'pelanggaran' sengaja di urutan terakhir — dia keadaan pengecualian,
  // bukan tahap lanjutan dari alur normal.
  const ORDER: ContentStatus[] = ['drafting', 'review', 'siap_upload', 'terjadwal', 'published', 'diiklankan', 'pelanggaran'];
  const [flowBusy, setFlowBusy] = useState(false);

  const nextActionFor = (s: ContentStatus): { target: ContentStatus; label: string; allowed: boolean } | null => {
    const priv = canAcc;
    // Tim utama + tim tambahan. Akun multi-tim (mis. copywriter yang juga
    // ikut distribusi) harus mendapat tombol alur dari KEDUA timnya —
    // kalau hanya `profile.team` yang dibaca, tombolnya mati padahal RLS
    // di database sudah mengizinkan, dan itu bentuk cerminan drift lagi.
    const teams = timAkun(profile);
    const diTim = (t: Team) => teams.indexOf(t) !== -1;
    switch (s) {
      case 'drafting':
        return { target: 'review', label: 'Selesai → Kirim ke Review', allowed: priv || diTim('creative') || diTim('vmt') || diTim('delta') };
      case 'review':
        return { target: 'siap_upload', label: '✓ ACC → Siap Upload (lead)', allowed: priv };
      case 'siap_upload':
        return { target: 'terjadwal', label: 'Jadwalkan → Terjadwal', allowed: priv || diTim('distribution') || diTim('delta') };
      case 'terjadwal':
        return { target: 'published', label: 'Tandai Sudah Tayang', allowed: priv || diTim('distribution') || diTim('delta') };
      case 'published':
        return { target: 'diiklankan', label: 'Tandai Diiklankan', allowed: priv || diTim('ads') || diTim('delta') };
      case 'pelanggaran':
        // Jalan keluar dari pelanggaran = perbaiki dari awal.
        return { target: 'drafting', label: 'Perbaiki → Kembalikan ke Drafting', allowed: priv || diTim('creative') || diTim('vmt') || diTim('distribution') || diTim('delta') };
      default:
        return null;
    }
  };

  const moveTo = async (target: ContentStatus) => {
    if (!editing) return;
    if (target === 'terjadwal' && !form.publish_date) {
      setError('Isi Tanggal tayang dulu sebelum menjadwalkan.');
      return;
    }
    setFlowBusy(true);
    setError('');
    const { error: err } = await supabase.from('contents').update({ status: target }).eq('id', editing.id);
    setFlowBusy(false);
    if (err) { setError('Gagal memindahkan — cek wewenang tim.'); return; }
    setModalOpen(false);
    load(true);
  };

  const canRequest = boleh(profile, TUGAS.requestBuat);
  // Mengangkat request = membuat konten baru, jadi syaratnya sama persis.
  const canLift = canCreateContent(profile);
  const [reqModalOpen, setReqModalOpen] = useState(false);
  const [reqForm, setReqForm] = useState({ title: '', account_id: '', requested_date: '', note: '' });
  const [reqBusy, setReqBusy] = useState<string | null>(null);
  const [reqError, setReqError] = useState('');

  const submitRequest = async () => {
    if (!reqForm.title.trim() || !profile) { setReqError('Judul/brief request wajib diisi.'); return; }
    // Masalah yang sama seperti di openCreate: dulu jatuh ke projects[0] kalau
    // sidebar 'Semua project' — request bisa nyasar ke klien lain diam-diam.
    if (projectFilter === 'all') {
      setReqError('Pilih project di sidebar dulu — request harus jelas untuk project mana.');
      return;
    }
    setReqBusy('submit');
    setReqError('');
    const { error: err } = await supabase.from('content_requests').insert({
      title: reqForm.title.trim(),
      project_id: projectFilter,
      account_id: reqForm.account_id || null,
      requested_date: reqForm.requested_date || null,
      note: reqForm.note.trim() || null,
      requester_id: profile.id,
      requester_name: profile.full_name || profile.email,
    });
    setReqBusy(null);
    if (err) { setReqError('Gagal mengirim request — hanya PM/lead yang bisa request.'); return; }
    setReqModalOpen(false);
    setReqForm({ title: '', account_id: '', requested_date: '', note: '' });
    load(true);
  };

  const liftRequest = async (rq: ContentRequest) => {
    if (!profile) return;
    setReqBusy(rq.id);
    const ins = await supabase
      .from('contents')
      .insert({
        title: rq.title,
        project_id: rq.project_id,
        account_id: rq.account_id,
        status: 'drafting' as ContentStatus,
        publish_date: rq.requested_date,
        created_by: profile.id,
      })
      .select('id')
      .single();
    if (!ins.error && ins.data) {
      const newId = (ins.data as { id: string }).id;
      // Asal-usul request dicatat sebagai Catatan umum.
      // (Sebelumnya ditulis ke production_note — field itu sudah tidak
      // ditampilkan lagi, jadi infonya dipindah ke sini agar tetap terbaca.)
      const originNote = ['Request oleh ' + (rq.requester_name || 'PM'), rq.note]
        .filter(Boolean)
        .join(' · ');
      if (originNote) {
        await supabase.from('content_notes').insert({
          content_id: newId,
          author_id: profile.id,
          author_name: profile.full_name || profile.email,
          field: 'umum',
          note: originNote,
        });
      }
      await supabase.from('content_requests')
        .update({ status: 'diangkat', created_content_id: newId })
        .eq('id', rq.id);
    }
    setReqBusy(null);
    // Dulu window.alert — diblokir di lingkungan ini, jadi kegagalannya diam.
    if (ins.error) setToast('Gagal mengangkat request — cek wewenang akunmu.');
    load(true);
  };

  /**
   * Tolak request. Konfirmasinya dulu memakai window.confirm yang diblokir,
   * jadi tombol Tolak diklik tanpa reaksi apa pun. Sekarang pakai modal.
   */
  const [rejReq, setRejReq] = useState<ContentRequest | null>(null);

  const confirmRejectRequest = async () => {
    const rq = rejReq;
    if (!rq) return;
    setReqBusy(rq.id);
    const { data, error } = await supabase
      .from('content_requests').update({ status: 'ditolak' }).eq('id', rq.id).select('id');
    setReqBusy(null);
    if (error) { setToast('Gagal menolak request.'); return; }
    // UPDATE yang ditolak RLS mengubah 0 baris tanpa error.
    if (!data || data.length === 0) {
      setToast('Tidak ada yang berubah — wewenang akunmu tidak mencukupi.');
      return;
    }
    setRejReq(null);
    load(true);
  };

  // ---- Hapus konten lewat ikon di kartu Board ----
  // Konfirmasi pakai modal in-app, bukan window.confirm (diblokir di environment ini).
  const [delRow, setDelRow] = useState<ContentRow | null>(null);
  const [delBusy, setDelBusy] = useState(false);
  const [delErr, setDelErr] = useState('');

  const confirmDeleteRow = async () => {
    if (!delRow) return;
    setDelBusy(true);
    setDelErr('');
    const { error: err } = await supabase.from('contents').delete().eq('id', delRow.id);
    setDelBusy(false);
    if (err) { setDelErr('Gagal menghapus. Hanya superadmin/manager yang bisa menghapus.'); return; }
    setDelRow(null);
    load(true);
  };

  // Ditaruh di sini, BUKAN di atas dekat blok realtime, karena delRow /
  // reqModalOpen / dupRows baru dideklarasikan di bawah — menyebutnya lebih
  // awal akan kena temporal dead zone saat render.
  const sedangSibuk = modalOpen || reqModalOpen || !!dupRows || !!delRow || saving;
  useEffect(() => {
    bekuRef.current = sedangSibuk;
    if (!sedangSibuk && tertundaRef.current) serapPerubahan();
  }, [sedangSibuk, serapPerubahan]);

  // Cerminan policy `contents_delete`. Sejak 21 Agustus disamakan dengan aturan
  // memindahkan status — jadi PM, Finance, HO, GA, HRD tidak lagi bisa menghapus
  // konten, sama seperti mereka tidak bisa menggesernya.
  const canDelete = canDeleteContent(profile);

  // Menghapus CATATAN konten punya barisnya sendiri di matriks. Policy
  // `notes_delete` sekarang berbunyi
  //   author_id = auth.uid() OR boleh('catatan_hapus_orang')
  // — jadi layar dan database bertanya ke tempat yang sama.
  const bisaHapusCatatan = boleh(profile, TUGAS.catatanHapusOrang);
  const nextStep = editing ? nextActionFor(editing.status) : null;
  const prevIdx = editing ? ORDER.indexOf(editing.status) : -1;
  const prevStep = editing && prevIdx > 0 ? ORDER[prevIdx - 1] : null;
  const editingDef = statusDef(form.status);

  // Konten BARU + sidebar sudah menunjuk satu project → project sudah pasti,
  // jadi tidak perlu ditanya ulang; cukup ditampilkan sebagai penanda.
  // Kalau sidebar 'Semua project' atau sedang mengedit konten lama, dropdown
  // tetap muncul (perlu untuk memilih / memindahkan project).
  const lockedProject = !editing && projectFilter !== 'all'
    ? (projects.find((p) => p.id === projectFilter) || null)
    : null;

  // Konten yang SUDAH ADA juga dikunci project-nya. Dropdown baru muncul
  // setelah menekan "Pindahkan ke project lain" — supaya konten tidak bisa
  // berpindah klien hanya karena dropdown tersenggol.
  // Bahan saran pencarian: kategori milik project yang sedang dipilih.
  const boardCategories = projectFilter === 'all'
    ? []
    : categories.filter((c) => c.project_id === projectFilter && c.is_active);

  // Kategori untuk DROPDOWN di modal — ikut project konten itu sendiri.
  // Kategori nonaktif tetap ditampilkan bila konten ini masih memakainya,
  // supaya tidak diam-diam hilang saat konten disimpan ulang.
  const modalCategories = categories.filter(
    (c) => c.project_id === form.project_id && (c.is_active || c.id === form.category_id)
  );

  const currentProject = projects.find((p) => p.id === form.project_id) || null;
  const projectLocked = !!lockedProject || (!!editing && !movingProject);
  const shownProject = lockedProject || currentProject;

  const NOTE_FIELD_LABELS: Record<string, string> = {
    title: 'Hook / Brief',
    visual_hook: 'Visual Hook',
    production_note: 'Catatan produksi (arsip)',
    caption: 'Caption',
    hashtags: 'Hashtag',
    account: 'Akun',
    category_id: 'Category Content',
    status: 'Status',
    deadline: 'Deadline',
    publish_date: 'Tanggal tayang',
    pic: 'PIC',
    platform: 'Platform',
    asset_url: 'Link Drive',
    post_url: 'Link Post',
    umum: 'Catatan umum',
  };

  const fieldNotes = (field: string) => notes.filter((n) => n.field === field);

  const noteBtn = (field: string) => {
    if (!editing) return null;
    const count = fieldNotes(field).length;
    return (
      <button
        type="button"
        className={`note-btn ${count ? 'has' : ''} ${openNoteField === field ? 'open' : ''}`}
        title={count ? `${count} catatan` : 'Tambah catatan'}
        onClick={() => { setOpenNoteField(openNoteField === field ? null : field); setNewNote(''); }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
        {count > 0 && <span>{count}</span>}
      </button>
    );
  };

  const noteSidePanel = () => {
    if (!editing || !openNoteField) return null;
    const field = openNoteField;
    const list = fieldNotes(field);
    return (
      <div className="note-side">
        <div className="note-side-head">
          <div>
            <div className="modal-col-label" style={{ marginBottom: 2 }}>Catatan</div>
            <b>{NOTE_FIELD_LABELS[field] || field}</b>
          </div>
          <button className="btn ghost" onClick={() => setOpenNoteField(null)}>✕</button>
        </div>
        <div className="note-side-body">
          {list.length === 0 && <div className="notes-empty">Belum ada catatan di field ini.</div>}
          {list.map((n) => (
            <div className="note-item" key={n.id}>
              <span className="row-avatar note-avatar">{initials(n.author_name)}</span>
              <div className="note-body">
                <div className="note-meta">
                  <b>{n.author_name || 'anonim'}</b>
                  <span>{new Date(n.created_at).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                </div>
                <div className="note-text">{n.note}</div>
              </div>
              {(profile?.id === n.author_id || bisaHapusCatatan) && (
                <button className="note-del" title="Hapus catatan" onClick={() => deleteNote(n)}>✕</button>
              )}
            </div>
          ))}
        </div>
        <div className="note-input">
          <input
            autoFocus
            value={newNote}
            placeholder="Tulis catatan…"
            onChange={(e) => setNewNote(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && addNote(field)}
          />
          <button className="btn" onClick={() => addNote(field)} disabled={noteBusy || !newNote.trim()}>Kirim</button>
        </div>
      </div>
    );
  };

  return (
    <>
      {/* Sorot baris yang dibuka dari Kalender Tayang.
          Ditaruh di sini, bukan di globals.css, supaya perubahan ini cukup
          satu berkas — pola yang sama dipakai ChatView.
          box-shadow inset dipakai, BUKAN background: latar baris sudah dipakai
          penanda pelanggaran (merah) dan tanpa-link-drive (amber); kalau ditimpa,
          penanda itu hilang selama sorotnya menyala. */}
      <style>{`
        /* Garis atas-bawah saja, TANPA bingkai penuh. Bayangan dipasang per
           sel; kalau memakai bingkai penuh, tiap kolom dapat garis tegaknya
           sendiri dan barisnya terlihat seperti kotak-kotak terpisah. */
        @keyframes baris-sorot-denyut {
          0%, 100% { box-shadow: inset 0  2px 0 rgba(245, 158, 11, .95),
                                 inset 0 -2px 0 rgba(245, 158, 11, .95),
                                 inset 0 0 26px rgba(245, 158, 11, .28); }
          50%      { box-shadow: inset 0  2px 0 rgba(245, 158, 11, .40),
                                 inset 0 -2px 0 rgba(245, 158, 11, .40),
                                 inset 0 0 10px rgba(245, 158, 11, .08); }
        }
        tr.baris-sorot > td { animation: baris-sorot-denyut 1.1s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) {
          tr.baris-sorot > td { animation: none;
            box-shadow: inset 0 2px 0 rgba(245, 158, 11, .95),
                        inset 0 -2px 0 rgba(245, 158, 11, .95); }
        }
      `}</style>
      <div className="topbar">
        <div style={{ display: 'flex', alignItems: 'baseline' }}>
          <h2>Board Pipeline</h2>
          <span className="top-note">{filtered.length} konten</span>
        </div>
        <div className="top-actions">
          {sorotan && (() => {
            /**
             * Berapa dari daftar itu yang benar-benar terlihat.
             *
             * Tautan brief bisa dibuka orang dari unit lain; RLS `contents`
             * menyaring sebagian barisnya tanpa bunyi apa pun. Tanpa angka ini
             * orang mengira Alpha-nya rusak — padahal memang tidak berhak.
             */
            // Saat tabelnya belum selesai dimuat, `rows` masih kosong dan
            // angkanya akan berkedip "0 terlihat" sekejap. Selama itu anggap
            // saja utuh — nanti dihitung ulang sendiri setelah data masuk.
            const ada = petaSorotan && rows.length > 0
              ? rows.filter((r) => petaSorotan[r.id]).length
              : sorotan.ids.length;
            const kurang = sorotan.ids.length - ada;
            return (
            <span
              title={kurang > 0
                ? `${kurang} dari ${sorotan.ids.length} konten tidak ditampilkan karena di luar wewenang akunmu`
                : 'Sedang menampilkan daftar konten tertentu'}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 8,
                border: '1px solid var(--accent)', background: 'var(--accent-soft)',
                color: 'var(--accent)', borderRadius: 999, padding: '5px 6px 5px 12px',
                fontSize: 12, fontWeight: 600, maxWidth: 360,
              }}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {sorotan.label}
                {kurang > 0 && (
                  <span style={{ fontWeight: 500, opacity: 0.8 }}>
                    {` · ${ada} terlihat`}
                  </span>
                )}
              </span>
              <button
                className="btn ghost"
                onClick={() => onTutupSorotan?.()}
                title="Kembali ke tampilan biasa"
                style={{ padding: '0 7px', lineHeight: '20px', color: 'inherit' }}
              >
                ✕
              </button>
            </span>
            );
          })()}
          <button className="btn" onClick={() => setColMenu(!colMenu)}>
            ☰ Kolom{hiddenCols.length ? ` (${hiddenCols.length})` : ''}
          </button>
          {canRequest && (
            <button className="btn" onClick={() => { setReqModalOpen(true); setReqError(''); }}>
              ✦ Request konten{visibleRequests.length > 0 ? ` (${visibleRequests.length})` : ''}
            </button>
          )}
          {canCreate && <button className="btn primary" onClick={openCreate}>+ Konten baru</button>}
        </div>
      </div>

      <div className="div-tabs">
        {DIVISIONS.map((d) => (
          <button key={d.key} className={`div-tab ${division === d.key ? 'active' : ''}`} onClick={() => setDivision(d.key)}>
            <span className="div-dot" style={{ background: d.color }} />
            {d.label}
            <span className="div-count">{divCounts[d.key]}</span>
          </button>
        ))}
      </div>

      {/* ---------------------------------------------------------------- *
          Deret lingkup muatan. Ini BUKAN penyaring tampilan seperti deret
          "Hari ini / Kemarin / 7 Hari" di kanan — yang ini menentukan apa
          yang benar-benar diambil dari server. Diletakkan paling atas
          supaya urutan membacanya jelas: pilih dulu apa yang dimuat, baru
          saring isinya.
       * ---------------------------------------------------------------- */}
      <div className="div-desc" style={{ gap: 6, flexWrap: 'wrap' }}>
        <span className="sub" style={{ fontFamily: 'inherit', marginRight: 2 }}>Muat</span>

        {/* Project yang memang belum punya konten sama sekali. Tanpa
            keterangan ini deretnya cuma kosong dan terlihat seperti rusak. */}
        {daftarBulan.length === 0 && (
          <span className="sub" style={{ fontFamily: 'inherit' }}>
            project ini belum punya konten sama sekali
          </span>
        )}

        {daftarBulan.map((b) => (
          <button
            key={b.kunci}
            className={`chip-btn ${lingkup === b.kunci ? 'active' : ''}`}
            onClick={() => setLingkup(b.kunci)}
            title={`${b.jml.toLocaleString('id-ID')} konten bertanggal tayang bulan ini · ${b.belum.toLocaleString('id-ID')} di antaranya belum tayang`}
          >
            {new Date(b.kunci + '-01T00:00:00').toLocaleDateString('id-ID', { month: 'short', year: 'numeric' })}
            {` (${(hanyaBelum ? b.belum : b.jml).toLocaleString('id-ID')})`}
          </button>
        ))}

        <button
          className={`chip-btn ${lingkup === 'SEMUA' ? 'active' : ''}`}
          onClick={() => setLingkup('SEMUA')}
          title="Seluruh bulan sekaligus. Paling berat — pakai hanya kalau memang perlu."
        >
          Semua bulan{jmlSemua ? ` (${(hanyaBelum ? jmlBelum : jmlSemua).toLocaleString('id-ID')})` : ''}
        </button>

        {/* Pemisah: yang di kiri memilih BULAN, yang di kanan menyaring
            ISI bulan itu. Dua hal berbeda, jadi jangan kelihatan seragam. */}
        <span style={{ width: 1, alignSelf: 'stretch', background: 'var(--border)', margin: '0 4px' }} />

        <button
          className={`chip-btn ${hanyaBelum ? 'active' : ''}`}
          onClick={() => setHanyaBelum(!hanyaBelum)}
          title={
            hanyaBelum
              ? 'Sedang menampilkan yang belum tayang saja. Klik untuk menampilkan semuanya lagi.'
              : 'Tampilkan hanya yang belum tayang, di dalam bulan yang sedang dipilih'
          }
          style={hanyaBelum ? { borderColor: 'var(--amber)', color: 'var(--amber)' } : undefined}
        >
          {hanyaBelum ? '✓ ' : ''}Belum tayang ({belumDiLingkup.toLocaleString('id-ID')})
        </button>

        <span className="sub" style={{ fontFamily: 'inherit', marginLeft: 4 }}>
          {hanyaBelum
            ? 'yang sudah tayang disembunyikan — klik lagi untuk menampilkannya'
            : projectFilter !== 'all'
              ? 'angkanya untuk project yang sedang dipilih'
              : 'penyaring di kanan bekerja di dalam yang dimuat ini'}
        </span>
      </div>

      <div className="div-desc">
        {/* Nama divisi dihapus dari sini — sudah terbaca dari tab di atas.
            Ruangnya dipakai untuk filter yang benar-benar dipakai sehari-hari. */}
        <div ref={searchBoxRef} style={{ position: 'relative', display: 'flex', alignItems: 'center', width: 280, maxWidth: '100%' }}>
          <svg
            width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"
            style={{ position: 'absolute', left: 11, opacity: 0.4, pointerEvents: 'none' }}
          >
            <circle cx="11" cy="11" r="7" />
            <line x1="16.5" y1="16.5" x2="21" y2="21" />
          </svg>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onFocus={() => {
              const r = searchBoxRef.current ? searchBoxRef.current.getBoundingClientRect() : null;
              if (r) setSearchPos({ top: r.bottom + 6, left: Math.min(r.left, Math.max(8, window.innerWidth - 308)) });
              setSearchFocus(true);
            }}
            onBlur={() => setSearchFocus(false)}
            placeholder="Cari apa saja — judul, akun, platform, kategori…"
            style={{
              width: '100%',
              padding: '7px 30px 7px 33px',
              background: 'var(--raised)',
              border: '1px solid ' + (searchFocus ? 'var(--accent)' : 'var(--border)'),
              borderRadius: 999,
              color: 'var(--text)',
              font: 'inherit',
              fontSize: 13,
              outline: 'none',
              transition: 'border-color .15s',
            }}
          />
          {searchFocus && searchPos && (
            <div
              style={{
                position: 'fixed',
                top: searchPos.top,
                left: searchPos.left,
                width: 'min(300px, calc(100vw - 24px))',
                maxHeight: 300,
                overflowY: 'auto',
                zIndex: 60,
                background: 'var(--raised)',
                border: '1px solid var(--border)',
                borderRadius: 10,
                padding: '10px 12px',
                boxShadow: '0 14px 36px rgba(0,0,0,.55)',
              }}
              // preventDefault supaya kotak cari tidak kehilangan fokus saat diklik
              onMouseDown={(e) => e.preventDefault()}
            >
              <div className="modal-col-label" style={{ marginBottom: 6 }}>Platform</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
                {PLATFORMS.map((pf) => (
                  <SuggestChip key={pf.key} label={pf.label} color={pf.color}
                    active={termActive(pf.label)} onPick={() => toggleTerm(pf.label)} />
                ))}
              </div>

              {boardCategories.length > 0 && (
                <>
                  <div className="modal-col-label" style={{ marginBottom: 6 }}>Kategori</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
                    {boardCategories.map((c) => (
                      <SuggestChip key={c.id} label={c.name} color={tagColor(c.name)}
                        active={termActive(c.name)} onPick={() => toggleTerm(c.name)} />
                    ))}
                  </div>
                </>
              )}

              <div className="modal-col-label" style={{ marginBottom: 6 }}>Status</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {STATUSES.map((st) => (
                  <SuggestChip key={st.key} label={st.label} color={st.color}
                    active={termActive(st.label)} onPick={() => toggleTerm(st.label)} />
                ))}
              </div>

              <div className="hint" style={{ marginTop: 10, marginBottom: 0 }}>
                Pilih beberapa platform sekaligus untuk melihat semuanya (<b>Instagram + TikTok</b>).
                Beda jenis akan disaring bersamaan — <b>TikTok + Berita</b> = konten TikTok yang kategorinya Berita.
              </div>
            </div>
          )}
          {search && (
            <button
              type="button"
              title="Hapus pencarian"
              onClick={() => setSearch('')}
              style={{
                position: 'absolute', right: 8,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                width: 18, height: 18, padding: 0,
                background: 'transparent', border: 'none', borderRadius: 999,
                color: 'var(--text-3)', cursor: 'pointer', fontSize: 13, lineHeight: 1,
              }}
            >✕</button>
          )}
        </div>
        <button
          type="button"
          className="btn"
          onClick={() => setOnlyTodo(!onlyTodo)}
          title="Tampilkan hanya konten yang belum ada link drive, atau sudah tayang tapi link post-nya kosong"
          style={{
            whiteSpace: 'nowrap',
            borderColor: onlyTodo ? 'var(--amber)' : undefined,
            color: onlyTodo ? 'var(--amber)' : undefined,
            background: onlyTodo ? 'rgba(245,158,11,.1)' : undefined,
            fontWeight: onlyTodo ? 600 : undefined,
          }}
        >
          ⚑ Perlu ditindak{todoCount > 0 ? ` (${todoCount})` : ''}
        </button>

        <button
          type="button"
          className="btn"
          onClick={() => setOnlyNoPic(!onlyNoPic)}
          title="Tampilkan hanya brief yang belum dibagi ke siapa pun — keempat slot PIC masih kosong"
          style={{
            whiteSpace: 'nowrap',
            borderColor: onlyNoPic ? 'var(--st-siap)' : undefined,
            color: onlyNoPic ? 'var(--st-siap)' : undefined,
            background: onlyNoPic ? 'rgba(121,246,246,.10)' : undefined,
            fontWeight: onlyNoPic ? 600 : undefined,
          }}
        >
          ◍ Tanpa PIC{noPicCount > 0 ? ` (${noPicCount})` : ''}
        </button>

        {/* Saklar, bukan aturan tetap: kalau nanti ada pengurutan per kolom,
            kelompok tanggal jadi tidak berarti dan harus bisa dimatikan. */}
        <button
          className="btn"
          onClick={() => { setKelompokTgl((v) => !v); setTglTertutup([]); }}
          title={kelompokTgl
            ? 'Tampilkan sebagai satu daftar panjang'
            : 'Pisahkan baris per Tanggal Tayang'}
          style={{
            borderColor: kelompokTgl ? 'var(--accent)' : undefined,
            color: kelompokTgl ? 'var(--accent)' : undefined,
            background: kelompokTgl ? 'var(--accent-soft)' : undefined,
            fontWeight: kelompokTgl ? 600 : undefined,
          }}
        >
          🗓 Per tanggal
        </button>

        {/*
          SATU tombol, bukan dua. Bar ini sudah berisi delapan kontrol; menambah
          dua lagi cuma untuk urutan itu boros.
          Bentuknya tombol + menu kecil, BUKAN tombol yang berputar lima keadaan:
          dengan lima keadaan, memilih "Judul A→Z" dari keadaan mati butuh tiga
          klik, dan kembali ke asal butuh dua lagi. Menu ini satu klik untuk
          membuka, satu klik untuk memilih — apa pun tujuannya.
          Urutan yang sedang aktif tetap tertulis DI TOMBOLNYA, jadi tidak ada
          yang tersembunyi di balik menu.
        */}
        <div style={{ position: 'relative' }}>
          <button
            className="btn"
            onClick={() => setUrutMenu((v) => !v)}
            title="Menata brief di dalam tiap kelompok tanggal — tanggalnya tidak tercampur"
            style={{
              borderColor: urutBrief !== 'asal' ? 'var(--accent)' : undefined,
              color: urutBrief !== 'asal' ? 'var(--accent)' : undefined,
              background: urutBrief !== 'asal' ? 'var(--accent-soft)' : undefined,
              fontWeight: urutBrief !== 'asal' ? 600 : undefined,
              whiteSpace: 'nowrap',
            }}
          >
            {URUT_PILIHAN.find((u) => u.key === urutBrief)?.tombol || '⇅ Sort'}
            <span style={{ marginLeft: 6, fontSize: 9, opacity: 0.7 }}>▾</span>
          </button>

          {urutMenu && (
            <>
              {/* Lapisan penutup: klik di mana pun menutup menunya. */}
              <div
                style={{ position: 'fixed', inset: 0, zIndex: 59 }}
                onMouseDown={() => setUrutMenu(false)}
              />
              <div
                style={{
                  position: 'absolute', top: 'calc(100% + 6px)', left: 0, zIndex: 60,
                  minWidth: 196, padding: 5, borderRadius: 10,
                  background: 'var(--panel)', border: '1px solid var(--border-strong)',
                  boxShadow: '0 14px 36px rgba(0,0,0,.5)',
                }}
              >
                <div style={{
                  fontSize: 10, fontFamily: 'var(--mono)', letterSpacing: '.1em',
                  textTransform: 'uppercase', color: 'var(--text-3)', padding: '6px 10px 8px',
                }}>
                  Sort di tiap tanggal
                </div>
                {URUT_PILIHAN.map((u) => (
                  <button
                    key={u.key}
                    onClick={() => { setUrutBrief(u.key); setUrutMenu(false); }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8, width: '100%',
                      padding: '8px 10px', borderRadius: 8, border: 0, textAlign: 'left',
                      font: 'inherit', fontSize: 12.5, cursor: 'pointer',
                      background: urutBrief === u.key ? 'var(--raised)' : 'transparent',
                      color: urutBrief === u.key ? 'var(--accent)' : 'inherit',
                      fontWeight: urutBrief === u.key ? 700 : 500,
                    }}
                  >
                    <span style={{ width: 12, flexShrink: 0 }}>{urutBrief === u.key ? '✓' : ''}</span>
                    {u.menu}
                  </button>
                ))}
                <div className="hint" style={{ padding: '4px 10px 6px', margin: 0 }}>
                  Kelompok tanggal tetap utuh — isinya saja yang tertata.
                </div>
              </div>
            </>
          )}
        </div>

        {kelompokTgl && grupTanggal && grupTanggal.length > 1 && (
          <button
            className="btn ghost"
            onClick={() =>
              setTglTertutup((v) =>
                v.length >= grupTanggal.length ? [] : grupTanggal.map((g) => g.kunci)
              )
            }
          >
            {tglTertutup.length >= grupTanggal.length ? 'Buka semua' : 'Tutup semua'}
          </button>
        )}

        <div className="range-tabs">
          {([['today', 'Hari ini'], ['yesterday', 'Kemarin'], ['week', '7 Hari'], ['all', 'Semua']] as [Range, string][]).map(([k, label]) => (
            <button
              key={k}
              className={`range-tab ${range === k ? 'active' : ''}`}
              disabled={!!pickDate}
              title="Berdasarkan Tanggal tayang"
              onClick={() => setRange(k)}
            >{label}</button>
          ))}
        </div>
        <div className="date-pick">
          <input
            type="date"
            value={pickDate}
            onChange={(e) => setPickDate(e.target.value)}
            title="Pilih tanggal tayang tertentu"
          />
          {pickDate && <button className="date-clear" onClick={() => setPickDate('')} title="Hapus filter tanggal">✕</button>}
        </div>
      </div>

      {loading ? (
        <p className="empty">Memuat…</p>
      ) : (
        <div className="content-area" style={{ paddingTop: 4 }}>
          {colMenu && (
            <div
              style={{
                display: 'flex', flexWrap: 'wrap', gap: 12,
                background: 'var(--raised)', border: '1px solid var(--border)',
                borderRadius: 10, padding: '12px 14px', marginBottom: 12,
              }}
            >
              {COLUMNS.map((c) => (
                <label key={c.key} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                  <input type="checkbox" checked={!hiddenCols.includes(c.key)} onChange={() => toggleCol(c.key)} />
                  {c.label}
                </label>
              ))}
            </div>
          )}

          {visibleRequests.length > 0 && (
            <div
              style={{
                background: 'var(--raised)', border: '1px solid var(--border)',
                borderRadius: 10, padding: '10px 14px', marginBottom: 12,
              }}
            >
              <div className="modal-col-label" style={{ marginBottom: 8 }}>
                Request dari Project Manager ({visibleRequests.length})
              </div>
              {visibleRequests.map((rq) => (
                <div
                  key={rq.id}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 10,
                    padding: '7px 0', borderTop: '1px solid var(--border)',
                  }}
                >
                  <span className="flag-dot" style={{ background: 'var(--req)', flexShrink: 0 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {rq.title}
                    </div>
                    <div className="sub" style={{ fontSize: 12 }}>
                      {accName(rq.account_id)}
                      {rq.requester_name ? ' · oleh ' + rq.requester_name : ''}
                      {rq.requested_date ? ' · butuh ' + fmtDate(rq.requested_date) : ''}
                      {rq.note ? ' · ' + rq.note : ''}
                    </div>
                  </div>
                  {canLift && (
                    <button className="btn" disabled={reqBusy === rq.id} onClick={() => liftRequest(rq)}>
                      {reqBusy === rq.id ? 'Memproses…' : '↑ Angkat'}
                    </button>
                  )}
                  {canTolakRequest && (
                    <button className="btn ghost danger-text" disabled={reqBusy === rq.id} onClick={() => setRejReq(rq)}>
                      Tolak
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="table-wrap" style={{ maxHeight: '68vh', overflow: 'auto' }}>
            <table style={{ tableLayout: 'fixed', width: tableWidth, minWidth: '100%' }}>
              <thead>
                <tr>
                  <th style={{
                    width: CHECK_COL_W, minWidth: CHECK_COL_W, maxWidth: CHECK_COL_W,
                    position: 'sticky', top: 0, background: 'var(--raised)', zIndex: 2,
                  }}>
                    <input
                      type="checkbox"
                      title="Pilih semua yang sedang tampil"
                      checked={filtered.length > 0 && selected.length === filtered.length}
                      ref={(el) => {
                        if (el) el.indeterminate = selected.length > 0 && selected.length < filtered.length;
                      }}
                      onChange={(e) => setSelected(e.target.checked ? filtered.map((r) => r.id) : [])}
                    />
                  </th>
                  {th('Konten', titleColW)}
                  {shownCols.map((c) => th(c.label, c.width))}
                </tr>
              </thead>
              <tbody>
                {daftarTampil.map((g) => {
                  const tertutup = tglTertutup.indexOf(g.kunci) !== -1;
                  const idsGrup = g.baris.map((r) => r.id);
                  const semuaTerpilih = idsGrup.length > 0 && idsGrup.every((id) => selected.indexOf(id) !== -1);
                  const nLanggar = g.baris.filter((r) => r.status === 'pelanggaran').length;
                  const nTanpaDrive = g.baris.filter((r) => r.status !== 'pelanggaran' && !r.asset_url).length;
                  const iniHariIni = g.kunci === kunciHariIni();
                  return (
                <Fragment key={g.kunci}>
                {grupTanggal && (
                  <tr>
                    <td
                      colSpan={shownCols.length + 2}
                      style={{
                        // Menempel tepat di bawah kepala tabel (tinggi th ~36px)
                        // supaya saat digulir selalu jelas sedang di tanggal mana.
                        position: 'sticky', top: 36, zIndex: 1,
                        background: 'var(--panel)',
                        borderTop: '1px solid var(--border)',
                        borderBottom: '1px solid var(--border)',
                        padding: '7px 16px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <input
                          type="checkbox"
                          title="Pilih semua konten di tanggal ini"
                          checked={semuaTerpilih}
                          ref={(el) => {
                            if (el) {
                              const seb = idsGrup.filter((id) => selected.indexOf(id) !== -1).length;
                              el.indeterminate = seb > 0 && seb < idsGrup.length;
                            }
                          }}
                          onChange={(e) =>
                            setSelected((v) =>
                              e.target.checked
                                ? v.concat(idsGrup.filter((id) => v.indexOf(id) === -1))
                                : v.filter((id) => idsGrup.indexOf(id) === -1)
                            )
                          }
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setTglTertutup((v) =>
                              tertutup ? v.filter((x) => x !== g.kunci) : v.concat(g.kunci)
                            )
                          }
                          style={{
                            display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0,
                            background: 'transparent', border: 0, padding: 0, cursor: 'pointer',
                            font: 'inherit', textAlign: 'left', color: 'inherit',
                          }}
                        >
                          <span style={{
                            display: 'inline-block', width: 9, flexShrink: 0,
                            transform: tertutup ? 'rotate(-90deg)' : 'none',
                            transition: 'transform .12s', color: 'var(--text-3)', fontSize: 10,
                          }}>&#9660;</span>
                          <span style={{
                            fontSize: 12.5, fontWeight: 700,
                            color: g.kunci === 'BELUM'
                              ? 'var(--amber)'
                              : iniHariIni ? 'var(--accent)' : 'var(--text)',
                          }}>
                            {judulTanggal(g.kunci)}
                          </span>
                          <span className="sub" style={{ fontSize: 11.5 }}>{g.baris.length} konten</span>
                          {nLanggar > 0 && (
                            <span style={{
                              fontSize: 10.5, padding: '1px 7px', borderRadius: 20, whiteSpace: 'nowrap',
                              background: 'color-mix(in srgb, var(--st-pelanggaran) 22%, transparent)',
                              color: 'var(--st-pelanggaran)',
                            }}>{nLanggar} pelanggaran</span>
                          )}
                          {nTanpaDrive > 0 && (
                            <span style={{
                              fontSize: 10.5, padding: '1px 7px', borderRadius: 20, whiteSpace: 'nowrap',
                              background: 'color-mix(in srgb, var(--amber) 20%, transparent)',
                              color: 'var(--amber)',
                            }}>{nTanpaDrive} tanpa link drive</span>
                          )}
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
                {!tertutup && g.baris.map((row) => {
                  const editable = canEditRow(profile, row.status);
                  const def = statusDef(row.status);
                  const targets = targetableStatuses(profile, row.status);
                  // Pelanggaran didahulukan atas penanda amber "belum ada link drive":
                  // konten yang kena pelanggaran jauh lebih mendesak, dan kalau dua
                  // warna ditumpuk hasilnya jadi cokelat lumpur yang tidak terbaca.
                  const langgar = row.status === 'pelanggaran';
                  const perluDrive = !langgar && !row.asset_url;
                  const barColor = langgar ? 'var(--st-pelanggaran)' : perluDrive ? 'var(--amber)' : null;
                  const rowCat = row.category_id
                    ? (categories.find((c) => c.id === row.category_id) || null)
                    : null;
                  return (
                    <tr
                      key={row.id}
                      id={'baris-' + row.id}
                      className={sorotId === row.id ? 'baris-sorot' : undefined}
                      // Semburat sewarna penandanya: merah untuk pelanggaran,
                      // amber untuk yang belum ada link drive.
                      style={
                        langgar
                          ? { backgroundImage: 'linear-gradient(rgba(239,68,68,.12), rgba(239,68,68,.12))' }
                          : perluDrive
                            ? { backgroundImage: 'linear-gradient(rgba(245,158,11,.07), rgba(245,158,11,.07))' }
                            : undefined
                      }
                      onContextMenu={(e) => { e.preventDefault(); openCtx(row, e.clientX, e.clientY); }}
                      onTouchStart={(e) => startLongPress(row, e)}
                      onTouchEnd={cancelLongPress}
                      onTouchMove={cancelLongPress}
                      onTouchCancel={cancelLongPress}
                    >
                      <td style={{
                        width: CHECK_COL_W,
                        boxShadow: barColor ? `inset 3px 0 0 ${barColor}` : undefined,
                      }}>
                        <input
                          type="checkbox"
                          checked={selected.includes(row.id)}
                          onChange={() => toggleSel(row.id)}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </td>
                      <td style={{ width: titleColW, maxWidth: titleColW }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span
                            className="flag-dot"
                            title={langgar ? 'Kena pelanggaran — perlu ditindak' : row.asset_url ? 'Aset siap' : 'Perlu link drive'}
                            style={{
                              background: langgar ? 'var(--st-pelanggaran)' : row.asset_url ? 'var(--green)' : 'var(--amber)',
                              flexShrink: 0,
                              // Titik pelanggaran diberi lingkar cahaya supaya langsung
                              // tertangkap mata saat memindai daftar panjang.
                              boxShadow: langgar ? '0 0 0 3px rgba(239,68,68,.25)' : undefined,
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => { if (!ctxMenu) openEdit(row); }}
                            title="Buka detail konten — klik kanan untuk aksi lain"
                            style={{
                              flex: 1, minWidth: 0, textAlign: 'left',
                              background: 'none', border: 'none', padding: 0,
                              font: 'inherit', fontSize: 13, fontWeight: 600,
                              color: 'var(--text)', cursor: 'pointer',
                              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                            }}
                          >
                            {plainTitle(row.title) || '(tanpa judul)'}
                          </button>
                        </div>
                      </td>

                      {shownCols.map((c) => {
                        if (c.key === 'akun') {
                          const h = accName(row.account_id);
                          // Alamat DIBACA dari kolom akun sesuai platform baris ini —
                          // tidak pernah ditebak dari handle. Kalau linknya belum diisi
                          // di Kelola Akses, sel ini tetap teks biasa. Lihat catatan
                          // panjang di accountUrl() pada lib/types.ts.
                          const url = accountUrl(accOf(row.account_id), row.platform);
                          // Dulu pakai className="sub" — 11,5px dengan warna --text-3
                          // yang paling pudar. Di layar terang hampir tidak terbaca,
                          // padahal nama akun ini yang paling sering dicari mata.
                          const gaya: React.CSSProperties = {
                            ...CLIP,
                            fontFamily: 'var(--mono)',
                            fontSize: 12.5,
                            fontWeight: 600,
                            letterSpacing: '.01em',
                            color: row.account_id ? 'var(--text-2)' : 'var(--text-3)',
                            fontStyle: row.account_id ? undefined : 'italic',
                          };
                          if (!url) {
                            return <td key={c.key} style={gaya} title={h}>{h}</td>;
                          }
                          // Padding & tinggi baris dibiarkan milik <td> supaya sejajar
                          // dengan kolom lain; <a> cuma membungkus teksnya.
                          return (
                            <td key={c.key} style={gaya} title={`${h} — klik untuk buka profil di tab baru`}>
                              <a
                                href={url}
                                target="_blank"
                                rel="noopener noreferrer"
                                // Klik di sini tidak boleh ikut membuka brief kontennya.
                                onClick={(e) => e.stopPropagation()}
                                style={{ color: 'inherit', textDecoration: 'none', textUnderlineOffset: 3 }}
                                onMouseEnter={(e) => {
                                  e.currentTarget.style.textDecoration = 'underline';
                                  e.currentTarget.style.color = 'var(--accent)';
                                }}
                                onMouseLeave={(e) => {
                                  e.currentTarget.style.textDecoration = 'none';
                                  e.currentTarget.style.color = 'var(--text-2)';
                                }}
                              >
                                {h}
                              </a>
                            </td>
                          );
                        }

                        if (c.key === 'platform') {
                          const pf = platformDef(row.platform);
                          return (
                            <td key={c.key}>
                              <select
                                value={row.platform || ''}
                                disabled={!editable}
                                onChange={(e) => patchRow(row, { platform: e.target.value || null }, 'Platform')}
                                style={{
                                  width: '100%', minWidth: 0,
                                  color: pf ? pf.color : undefined,
                                  fontWeight: pf ? 600 : undefined,
                                }}
                              >
                                <option value="">— pilih —</option>
                                {PLATFORMS.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
                              </select>
                            </td>
                          );
                        }

                        if (c.key === 'kategori') {
                          const list = catsForRow(row);
                          return (
                            <td key={c.key}>
                              {list.length === 0 ? (
                                <span className="sub">—</span>
                              ) : (
                                <select
                                  value={row.category_id || ''}
                                  disabled={!editable}
                                  onChange={(e) => patchRow(row, { category_id: e.target.value || null }, 'Kategori')}
                                  style={{
                                    width: '100%',
                                    minWidth: 0,
                                    color: rowCat ? tagColor(rowCat.name) : undefined,
                                    fontWeight: rowCat ? 600 : undefined,
                                  }}
                                >
                                  <option value="">— tanpa kategori —</option>
                                  {list.map((x) => (
                                    <option key={x.id} value={x.id}>{x.name}{x.is_active ? '' : ' (nonaktif)'}</option>
                                  ))}
                                </select>
                              )}
                            </td>
                          );
                        }

                        if (c.key === 'status') {
                          const canMove = targets.length > 1;
                          return (
                            <td key={c.key}>
                              <select
                                value={row.status}
                                disabled={!canMove}
                                title={canMove ? undefined : 'Tahap ini dikelola tim lain'}
                                onChange={(e) => moveStatusInline(row, e.target.value as ContentStatus)}
                                style={{ width: '100%', minWidth: 0, color: def.color, fontWeight: 600 }}
                              >
                                {STATUSES.filter((s) => targets.includes(s.key) || s.key === row.status).map((s) => (
                                  <option key={s.key} value={s.key}>{s.label}</option>
                                ))}
                              </select>
                            </td>
                          );
                        }

                        if (c.key === 'caption') {
                          const has = !!(row.caption || row.hashtags);
                          return (
                            <td key={c.key}>
                              <button
                                className="btn"
                                disabled={!has}
                                onClick={() => copyRowCaption(row)}
                                title={has ? 'Salin caption + hashtag' : 'Caption & hashtag masih kosong'}
                                style={{
                                  fontSize: 12, padding: '4px 10px',
                                  color: copiedRow === row.id ? 'var(--green)' : undefined,
                                  opacity: has ? 1 : 0.4,
                                }}
                              >
                                {copiedRow === row.id ? '✓ Tersalin' : 'Copy ⧉'}
                              </button>
                            </td>
                          );
                        }

                        if (c.key === 'drive' || c.key === 'post') {
                          const field = c.key === 'drive' ? 'asset_url' : 'post_url';
                          const val = (c.key === 'drive' ? row.asset_url : row.post_url) || '';
                          // Sudah tayang tapi link post belum diisi → tandai selnya,
                          // supaya jelas kenapa baris ini terhitung "perlu ditindak".
                          const lacking = c.key === 'post'
                            && !val
                            && (row.status === 'published' || row.status === 'diiklankan');
                          return (
                            <td key={c.key} style={lacking ? { boxShadow: 'inset 0 0 0 1px var(--amber)', borderRadius: 8 } : undefined}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                                <CellInput
                                  value={val}
                                  disabled={!editable}
                                  placeholder={c.key === 'drive' ? 'link / nama file' : 'https://…'}
                                  onSave={(v) => patchRow(row, { [field]: v || null }, c.label)}
                                />
                                {isUrl(val) && (
                                  <a
                                    className="open-link"
                                    href={val.trim()}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title="Buka di tab baru"
                                    style={{ flexShrink: 0 }}
                                  >↗</a>
                                )}
                              </div>
                            </td>
                          );
                        }

                        if (c.key === 'ads') {
                          return (
                            <td key={c.key}>
                              <CellInput
                                value={row.ads_code || ''}
                                disabled={!editable}
                                placeholder="kode ads"
                                mono
                                onSave={(v) => patchRow(row, { ads_code: v || null }, 'Kode Ads')}
                              />
                            </td>
                          );
                        }

                        if (c.key === 'pic') {
                          return (
                            <td key={c.key}>
                              <PicCell
                                row={row}
                                members={members}
                                disabled={!editable}
                                onSave={(field, val) => patchRow(row, { [field]: val }, 'PIC')}
                              />
                            </td>
                          );
                        }

                        return <td key={c.key} className="sub" style={CLIP}>{fmtDate(row.publish_date)}</td>;
                      })}
                    </tr>
                  );
                })}
                </Fragment>
                  );
                })}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={shownCols.length + 2} className="empty">
                      Tidak ada konten yang cocok dengan filter ini.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {selected.length > 0 && (
            <div
              className="bulk-bar"
              style={{
                position: 'fixed',
                left: '50%',
                bottom: 26,
                transform: 'translateX(-50%)',
                zIndex: 70,
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                padding: '10px 14px',
                background: 'var(--raised)',
                border: '1px solid var(--border)',
                borderRadius: 999,
                boxShadow: '0 14px 36px rgba(0,0,0,.55)',
              }}
            >
              <span style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' }}>
                {selected.length} dipilih
              </span>
              <button
                className="btn ghost"
                style={{ whiteSpace: 'nowrap', position: 'relative' }}
                onClick={() => setBulkStatusOpen((o) => !o)}
              >
                ⇄ <span className="bulk-long">Ubah status</span>
                <span className="bulk-short">Status</span>
              </button>
              <button
                className="btn ghost"
                style={{ whiteSpace: 'nowrap' }}
                disabled={tautanBusy}
                title="Buat satu tautan berisi brief yang tercentang — untuk dicantumkan di pengajuan lembur"
                onClick={() => { setBulkStatusOpen(false); buatTautan(selected); }}
              >
                🔗 <span className="bulk-long">{tautanBusy ? 'Membuat tautan…' : 'Salin tautan'}</span>
                <span className="bulk-short">Tautan</span>
              </button>
              <button
                className="btn primary"
                style={{ whiteSpace: 'nowrap' }}
                onClick={() => { setBulkStatusOpen(false); openDup(rows.filter((r) => selected.includes(r.id))); }}
              >
                ⧉ <span className="bulk-long">Duplikat ke platform lain</span>
                <span className="bulk-short">Duplikat</span>
              </button>
              <button
                className="btn ghost"
                title="Batalkan pilihan"
                onClick={() => { setBulkStatusOpen(false); setSelected([]); }}
              >✕</button>

              {bulkStatusOpen && (
                <div
                  style={{
                    position: 'absolute', bottom: 'calc(100% + 10px)', left: '50%',
                    transform: 'translateX(-50%)',
                    background: 'var(--panel)', border: '1px solid var(--border-strong)',
                    borderRadius: 12, padding: 6, minWidth: 190,
                    boxShadow: '0 14px 36px rgba(0,0,0,.55)',
                  }}
                >
                  <div style={{
                    fontSize: 10.5, fontFamily: 'var(--mono)', letterSpacing: '.1em',
                    textTransform: 'uppercase', color: 'var(--text-3)', padding: '6px 10px 8px',
                  }}>
                    Pindahkan {selected.length} konten ke
                  </div>
                  {ORDER.map((st) => {
                    const def = statusDef(st);
                    return (
                      <button
                        key={st}
                        onClick={() => applyBulkStatus(st)}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 9, width: '100%',
                          padding: '9px 10px', borderRadius: 8, background: 'transparent',
                          border: 0, textAlign: 'left', fontSize: 13, fontWeight: 600,
                        }}
                        onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover)'; }}
                        onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                      >
                        <span style={{
                          width: 8, height: 8, borderRadius: '50%',
                          background: def.color, flexShrink: 0,
                        }} />
                        {def.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/*
            Dulu ini satu paragraf panjang. Di layar lebar `.cal-legend` tidak
            punya batas lebar, jadi kalimatnya memanjang satu baris penuh dari
            tepi ke tepi dan terbaca menyambung semua — tidak ada yang membacanya
            sampai habis. Dipecah jadi baris-baris pendek dan dibatasi lebarnya.
          */}
          <div className="cal-legend" style={{ maxWidth: 760 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div>
                <b>Mengisi</b> — ketik langsung di kolomnya; tersimpan otomatis saat pindah kolom
                atau tekan Enter, Esc untuk batal.
              </div>
              <div>
                <b>Membuka brief</b> — klik judul kontennya. Klik kanan pada baris
                (tekan-tahan di HP) untuk duplikat, salin caption, dan hapus.
              </div>
              <div>
                <b>Beberapa sekaligus</b> — centang barisnya, lalu <b>⇄ Ubah status</b> untuk
                memindahkan tahapnya, atau <b>🔗 Salin tautan</b> untuk membuat satu alamat
                berisi brief tercentang; tinggal ditempel di kolom link pengajuan lembur.
              </div>
              <div>
                <b>Sort</b> — menata brief menurut nomor atau abjad, di dalam tiap tanggal;
                tanggalnya tidak pernah tercampur. Pada urutan nomor, judul tanpa nomor turun
                ke bawah.
              </div>
              <div>
                <b>Filter tanggal</b> — mengikuti Tanggal tayang. Konten yang belum dijadwalkan
                hanya muncul di rentang <b>Semua</b>.
              </div>
              <div>
                <b>Kolom yang tidak bisa diketik</b> — tahapnya sedang dikelola tim lain.
              </div>
            </div>
          </div>

          {muatBermasalah && (
            <div
              onClick={() => { gagalMuat.current = 0; load(true); }}
              title="Data terakhir yang berhasil dimuat tetap ditampilkan — tidak ada yang hilang. Klik untuk mencoba lagi sekarang."
              style={{
                position: 'fixed', left: 16, bottom: adaPerubahan ? 64 : 16, zIndex: 91, cursor: 'pointer',
                display: 'flex', alignItems: 'center', gap: 8,
                padding: '9px 14px', borderRadius: 22, fontSize: 12.5,
                background: 'var(--panel)', color: 'var(--text-2)',
                border: '1px solid var(--amber)',
                boxShadow: '0 10px 30px rgba(0,0,0,.45)',
              }}
            >
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--amber)' }} />
              {muatProgres && muatProgres.sudah > 0
                ? `Baru ${muatProgres.sudah.toLocaleString('id-ID')} konten yang termuat — sisanya gagal. Mencoba lagi…`
                : 'Gagal menyegarkan — yang tampil data terakhir. Mencoba lagi…'}
            </div>
          )}

          {/* Penanda "sedang mencicil". Tanpa ini, papan yang masih terisi
              separuh terlihat seperti papan yang datanya kurang. */}
          {!muatBermasalah && muatProgres && !muatProgres.selesai && (
            <div
              style={{
                position: 'fixed', left: 16, bottom: adaPerubahan ? 64 : 16, zIndex: 91,
                display: 'flex', alignItems: 'center', gap: 8,
                padding: '9px 14px', borderRadius: 22, fontSize: 12.5,
                background: 'var(--panel)', color: 'var(--text-2)',
                border: '1px solid var(--accent)',
                boxShadow: '0 10px 30px rgba(0,0,0,.45)',
              }}
            >
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent)' }} />
              Memuat konten… {muatProgres.sudah.toLocaleString('id-ID')} termuat
            </div>
          )}

          {adaPerubahan && (
            <div
              onClick={serapPerubahan}
              title="Rekan lain baru mengubah data. Sengaja belum dimuat supaya isian kamu tidak tertimpa — klik kalau mau memuat sekarang."
              style={{
                position: 'fixed', left: 16, bottom: 16, zIndex: 90, cursor: 'pointer',
                display: 'flex', alignItems: 'center', gap: 8,
                padding: '9px 14px', borderRadius: 22, fontSize: 12.5,
                background: 'var(--panel)', color: 'var(--text-2)',
                // Biru, BUKAN amber. Di seluruh Alpha amber berarti "ada yang
                // perlu ditindak" — lewat deadline, sebaiknya ditunjuk, foto
                // kebesaran. Memakai amber di sini membuat kabar baik terbaca
                // sebagai peringatan.
                border: '1px solid var(--accent)',
                boxShadow: '0 10px 30px rgba(0,0,0,.45)',
              }}
            >
              <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent)' }} />
              {/* Kalimat lama: "Ada perubahan dari anggota lain — ditahan sampai
                  kamu selesai". Subjeknya kabur: yang ditahan itu perubahan
                  MEREKA, tapi terbaca seolah KAMU yang sedang dibatasi sistem.
                  Beberapa Copywriter melaporkannya sebagai "sistem membatasi
                  pengerjaan" padahal justru sebaliknya — isian mereka sedang
                  dilindungi. Sekarang kabar baiknya yang ditaruh di depan. */}
              <b style={{ color: 'var(--text)' }}>Isianmu aman</b>
              <span>— perubahan dari rekan dimuat setelah kamu selesai</span>
            </div>
          )}

          {toast && (
            <div className="toast" onClick={() => setToast('')}>
              <span className="toast-dot" />
              {toast}
            </div>
          )}
        </div>
      )}
      {reqModalOpen && (
        <div className="overlay">
          <div className="modal" style={{ maxWidth: 440 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: 'var(--req)' }} />
                  Request konten
                </div>
                <div className="modal-title">Request Konten Baru</div>
                {/* Ditonjolkan supaya jelas ini wewenang Project Manager, bukan tim lain */}
                <div style={{ margin: '7px 0 4px' }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 7,
                      padding: '5px 13px',
                      borderRadius: 999,
                      border: '1px solid var(--req)',
                      background: 'color-mix(in srgb, var(--req) 16%, transparent)',
                      color: 'var(--req)',
                      fontSize: 12.5,
                      fontWeight: 700,
                      letterSpacing: '.05em',
                      textTransform: 'uppercase',
                    }}
                  >
                    <span style={{ width: 7, height: 7, borderRadius: 999, background: 'var(--req)' }} />
                    Project Manager
                  </span>
                </div>
                <div className="modal-sub">
                  Diajukan oleh <b>Project Manager</b>. Masuk antrian Request di board —
                  tim Creative yang mengangkatnya jadi Drafting.
                </div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setReqModalOpen(false)}>✕</button>
            </div>
            <div style={{ padding: '18px 24px' }}>
              <div className="field">
                <label>Judul / brief singkat</label>
                <textarea
                  ref={growRef}
                  value={reqForm.title}
                  onInput={autoGrow}
                  onChange={(e) => setReqForm({ ...reqForm, title: e.target.value })}
                  placeholder="mis. Konten testimoni mitra untuk campaign Agustus"
                />
              </div>
              <div className="field-row">
                <div className="field">
                  <label>Akun</label>
                  <select value={reqForm.account_id} onChange={(e) => setReqForm({ ...reqForm, account_id: e.target.value })}>
                    <option value="">— pilih —</option>
                    {accountsOfProject(projectFilter !== 'all' ? projectFilter : '').map((a) => (
                      <option key={a.id} value={a.id}>{a.handle}</option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label>Tanggal dibutuhkan</label>
                  <input type="date" value={reqForm.requested_date}
                    onChange={(e) => setReqForm({ ...reqForm, requested_date: e.target.value })} />
                </div>
              </div>
              <div className="field">
                <label>Catatan (opsional)</label>
                <textarea
                  ref={growRef}
                  value={reqForm.note}
                  onInput={autoGrow}
                  onChange={(e) => setReqForm({ ...reqForm, note: e.target.value })}
                  placeholder="Konteks, referensi, atau keperluan campaign"
                />
              </div>
              {reqError && <p className="error-msg">{reqError}</p>}
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" onClick={() => setReqModalOpen(false)} disabled={reqBusy === 'submit'}>Batal</button>
                <button className="btn primary" onClick={submitRequest} disabled={reqBusy === 'submit' || !reqForm.title.trim()}>
                  {reqBusy === 'submit' ? 'Mengirim…' : 'Kirim Request'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {modalOpen && (
        <div className="overlay">
          <div className="modal-wrap">
          <div className="modal">
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: editingDef.color }} />
                  {editing ? `${editingDef.label} · Tim ${editingDef.ownerTeam}` : 'Konten baru · Creative'}
                </div>
                <div className="modal-title">{editing ? 'Detail Konten' : 'Buat brief konten baru'}</div>
                <div className="modal-sub">
                  {readOnly
                    ? 'Mode lihat — tahap ini dikelola tim lain.'
                    : 'Creative mengisi brief & aset. Caption, jadwal, dan ads menyusul di Distribution & Ads.'}
                </div>
                {editing && (
                  <button
                    className={`umum-note ${fieldNotes('umum').length ? 'has' : ''} ${openNoteField === 'umum' ? 'open' : ''}`}
                    onClick={() => { setOpenNoteField(openNoteField === 'umum' ? null : 'umum'); setNewNote(''); }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                      strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                    </svg>
                    Catatan umum
                    {fieldNotes('umum').length > 0 && <span className="umum-count">{fieldNotes('umum').length}</span>}
                  </button>
                )}
                {error && <p className="error-msg" style={{ margin: '8px 0 0' }}>{error}</p>}
              </div>
              {/* Aksi utama ditaruh di atas — tidak perlu scroll ke bawah dulu
                  untuk menyimpan. marginLeft auto menjaga posisinya tetap di
                  kanan, baik saat .modal-close melayang maupun ikut alur. */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto', flexShrink: 0 }}>
                {!readOnly && (
                  <button className="btn primary" onClick={save} disabled={saving}>
                    {saving ? 'Menyimpan…' : 'Simpan'}
                  </button>
                )}
              </div>
              <button
                className="btn ghost modal-close"
                title={readOnly ? 'Tutup' : 'Batal — tutup tanpa menyimpan'}
                onClick={() => setModalOpen(false)}
              >✕</button>
            </div>
            <div className="modal-body">
              <div>
                <div className="modal-col-label">Brief utama</div>
                <div className="field">
                  <label>Hook / Brief{noteBtn('title')}</label>
                  <div
                    className={`rich-input ${readOnly ? 'ro' : ''}`}
                    contentEditable={!readOnly}
                    suppressContentEditableWarning
                    data-placeholder="Tulis hook & brief konten… mis. 5 film Indonesia hidden gem bulan ini"
                    ref={(el) => {
                      const key = editing ? editing.id : 'new';
                      if (el && el.dataset.init !== key) {
                        el.innerHTML = mdToHtml(form.title);
                        el.dataset.init = key;
                      }
                    }}
                    onInput={(e) => {
                      const md = htmlToMd(e.currentTarget).replace(/^\n+/, '');
                      setForm((f) => ({ ...f, title: md }));
                    }}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
                        e.preventDefault();
                        document.execCommand('bold');
                        const md = htmlToMd(e.currentTarget).replace(/^\n+/, '');
                        setForm((f) => ({ ...f, title: md }));
                      }
                    }}
                    onPaste={(e) => {
                      e.preventDefault();
                      const text = e.clipboardData.getData('text/plain');
                      document.execCommand('insertText', false, text);
                    }}
                  />
                  <div className="hint">Blok teks lalu tekan Ctrl+B untuk bold.</div>
                </div>
                <div className="field">
                  <label>
                    Visual Hook (referensi){noteBtn('visual_hook')}
                    {isUrl(form.visual_hook) && (
                      <a className="open-link" href={form.visual_hook.trim()} target="_blank" rel="noopener noreferrer">Buka ↗</a>
                    )}
                  </label>
                  <input
                    value={form.visual_hook}
                    disabled={readOnly}
                    onChange={(e) => setForm({ ...form, visual_hook: e.target.value })}
                    placeholder="Link / nama file referensi"
                  />
                </div>
                <div className="field">
                  <label>Caption (diisi Distribution){noteBtn('caption')}</label>
                  <textarea
                    ref={growRef}
                    value={form.caption}
                    disabled={readOnly}
                    onInput={autoGrow}
                    onChange={(e) => setForm({ ...form, caption: e.target.value })}
                    placeholder="Caption final untuk upload"
                  />
                </div>
                <div className="field">
                  <label>Hashtag{noteBtn('hashtags')}</label>
                  <textarea
                    ref={growRef}
                    value={form.hashtags}
                    disabled={readOnly}
                    onInput={autoGrow}
                    onChange={(e) => setForm({ ...form, hashtags: e.target.value })}
                    placeholder="#filmindonesia #rekomendasifilm #fyp"
                  />
                  <div className="hint">Pisahkan dengan spasi. Otomatis ikut tersalin bersama caption di bawah.</div>
                </div>
                <div className="field">
                  <label>
                    Caption + Hashtag (siap salin)
                    <button
                      type="button"
                      className="open-link"
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        font: 'inherit',
                        cursor: combinedCaption ? 'pointer' : 'not-allowed',
                        opacity: combinedCaption ? 1 : 0.45,
                        color: copied ? 'var(--green)' : undefined,
                      }}
                      onClick={copyCombined}
                      disabled={!combinedCaption}
                      title={combinedCaption ? 'Salin ke clipboard' : 'Isi caption / hashtag dulu'}
                    >
                      {copied ? '✓ Tersalin' : 'Copy ⧉'}
                    </button>
                  </label>
                  <textarea
                    ref={(el) => { combinedRef.current = el; growRef(el); }}
                    value={combinedCaption}
                    readOnly
                    onFocus={(e) => e.currentTarget.select()}
                    placeholder="Otomatis terisi dari Caption + Hashtag di atas"
                    style={{ background: 'var(--raised)', cursor: 'text' }}
                  />
                  <div className="hint">
                    Terisi otomatis — tidak perlu diketik. Klik <b>Copy</b> lalu tempel langsung ke TikTok/Instagram.
                  </div>
                </div>
              </div>
              <div>
                <div className="modal-col-label">Detail &amp; aset</div>
                <div className="field">
                  <label>Project</label>
                  {projectLocked ? (
                    <>
                      <div className="status-chip" style={{ ['--sc' as never]: 'var(--accent)' }}>
                        <span className="sq" style={{ background: 'var(--accent)' }} />
                        {shownProject
                          ? shownProject.name + (shownProject.vertical ? ' · ' + shownProject.vertical : '')
                          : '— belum ada project —'}
                      </div>
                      {lockedProject ? (
                        <div className="hint">Ikut project aktif di sidebar — ganti lewat selector Project di kiri.</div>
                      ) : canAcc && !readOnly ? (
                        <button className="btn ghost flow-back" onClick={() => setMovingProject(true)}>
                          ⇄ Pindahkan ke project lain
                        </button>
                      ) : (
                        <div className="hint">Project konten tidak bisa diubah — hubungi lead kalau salah project.</div>
                      )}
                    </>
                  ) : (
                    <>
                      <select
                        value={form.project_id}
                        disabled={readOnly}
                        onChange={(e) => setForm({ ...form, project_id: e.target.value, account_id: '', category_id: '' })}
                      >
                        <option value="">— pilih —</option>
                        {projects.map((pr) => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
                      </select>
                      {editing && (
                        <div className="hint" style={{ color: 'var(--amber)' }}>
                          Memindahkan project juga memindahkan konten ini dari papan klien lama. Pilihan akun ikut direset.
                        </div>
                      )}
                    </>
                  )}
                </div>
                <div className="field-row">
                  <div className="field">
                    <label>Akun{noteBtn('account')}</label>
                    <PilihCari
                      value={form.account_id}
                      disabled={readOnly}
                      placeholder="Ketik nama akun…"
                      onChange={(id) => setForm({ ...form, account_id: id })}
                      options={accountsOfProject(form.project_id).map((a) => {
                        // Akun universal ditandai supaya jelas dia bukan milik
                        // project ini — kalau tidak, orang mengira daftarnya
                        // salah waktu melihat akun judul film lain.
                        const umum = !!a.universal && a.project_id !== form.project_id;
                        return {
                          id: a.id,
                          label: a.handle,
                          sub: umum
                            ? `akun umum${a.label ? ' · ' + a.label : ''}`
                            : (a.label || undefined),
                          cari: umum ? 'umum universal' : undefined,
                        };
                      })}
                    />
                  </div>
                  <div className="field">
                    <label>Platform{noteBtn('platform')}</label>
                    <select
                      value={form.platform}
                      disabled={readOnly}
                      onChange={(e) => setForm({ ...form, platform: e.target.value })}
                      style={{ color: platformDef(form.platform)?.color, fontWeight: form.platform ? 600 : undefined }}
                    >
                      <option value="">— pilih —</option>
                      {PLATFORMS.map((pf) => <option key={pf.key} value={pf.key}>{pf.label}</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label>Category Content{noteBtn('category_id')}</label>
                    <PilihCari
                      value={form.category_id}
                      disabled={readOnly || !form.project_id}
                      kosongLabel="— tanpa kategori —"
                      placeholder="Ketik nama kategori…"
                      onChange={(id) => setForm({ ...form, category_id: id })}
                      options={modalCategories.map((c) => ({
                        id: c.id,
                        label: c.name + (c.is_active ? '' : ' (nonaktif)'),
                        warna: tagColor(c.name),
                      }))}
                    />
                    {form.project_id && modalCategories.length === 0 && (
                      <div className="hint">
                        Project ini belum punya kategori — tambahkan di <b>Kelola Akses → Kategori Konten</b>.
                      </div>
                    )}
                  </div>
                </div>
                <div className="field">
                  <label>Status{noteBtn('status')}</label>
                  <div className="status-chip" style={{ ['--sc' as never]: editingDef.color }}>
                    <span className="sq" style={{ background: editingDef.color }} />
                    {editingDef.label} · {editingDef.ownerTeam}
                  </div>
                  {editing && nextStep && nextStep.allowed && (
                    <button className="btn primary flow-btn" disabled={flowBusy || saving} onClick={() => moveTo(nextStep.target)}>
                      {flowBusy ? 'Memproses…' : nextStep.label}
                    </button>
                  )}
                  {editing && nextStep && !nextStep.allowed && (
                    <div className="hint" style={{ marginTop: 6 }}>
                      Perpindahan tahap ini menunggu {editing.status === 'review' ? 'ACC lead' : 'tim ' + statusDef(nextStep.target).ownerTeam}.
                    </div>
                  )}
                  {editing && canDelete && prevStep && (
                    <button className="btn ghost flow-back" disabled={flowBusy} onClick={() => moveTo(prevStep)}>
                      ↩ Kembalikan ke {statusDef(prevStep).label}
                    </button>
                  )}
                  {!editing && <div className="hint">Konten baru otomatis masuk Drafting — perpindahan tahap lewat tombol, diatur sistem.</div>}
                </div>
                <div className="field">
                  <label>Tanggal tayang{noteBtn('publish_date')}</label>
                  <input type="date" value={form.publish_date} disabled={readOnly} onChange={(e) => setForm({ ...form, publish_date: e.target.value })} />
                </div>
                <div className="field-row">
                  <div className="field">
                    <label>PIC Copywriter{noteBtn('pic')}</label>
                    <PilihCari
                      value={form.pic_copywriter}
                      disabled={readOnly}
                      kosongLabel="—"
                      placeholder="Ketik nama…"
                      onChange={(id) => setForm({ ...form, pic_copywriter: id })}
                      options={membersOf('creative', form.pic_copywriter).map((m) => ({
                        id: m.id, label: labelAnggota(m), sub: TEAM_LABEL[m.team],
                      }))}
                    />
                  </div>
                  <div className="field">
                    <label>PIC Content</label>
                    <PilihCari
                      value={form.pic_creative}
                      disabled={readOnly}
                      kosongLabel="—"
                      placeholder="Ketik nama…"
                      onChange={(id) => setForm({ ...form, pic_creative: id })}
                      options={membersOf('creative', form.pic_creative).map((m) => ({
                        id: m.id, label: labelAnggota(m), sub: TEAM_LABEL[m.team],
                      }))}
                    />
                  </div>
                </div>
                <div className="field-row">
                  <div className="field">
                    <label>PIC Distribution</label>
                    <PilihCari
                      value={form.pic_distribution}
                      disabled={readOnly}
                      kosongLabel="—"
                      placeholder="Ketik nama…"
                      onChange={(id) => setForm({ ...form, pic_distribution: id })}
                      options={membersOf('distribution', form.pic_distribution).map((m) => ({
                        id: m.id, label: labelAnggota(m), sub: TEAM_LABEL[m.team],
                      }))}
                    />
                  </div>
                  <div className="field">
                    <label>PIC Ads</label>
                    <PilihCari
                      value={form.pic_ads}
                      disabled={readOnly}
                      kosongLabel="—"
                      placeholder="Ketik nama…"
                      onChange={(id) => setForm({ ...form, pic_ads: id })}
                      options={membersOf('ads', form.pic_ads).map((m) => ({
                        id: m.id, label: labelAnggota(m), sub: TEAM_LABEL[m.team],
                      }))}
                    />
                  </div>
                </div>
                <div className="field">
                  <label>
                    Link Drive (aset jadi){noteBtn('asset_url')}
                    {isUrl(form.asset_url) && (
                      <a className="open-link" href={form.asset_url.trim()} target="_blank" rel="noopener noreferrer">Buka ↗</a>
                    )}
                  </label>
                  <input
                    value={form.asset_url}
                    disabled={readOnly}
                    onChange={(e) => setForm({ ...form, asset_url: e.target.value })}
                    placeholder="mis. [05] FILM_2607.mov / link Drive"
                  />
                  <div className="hint">Tempel link/nama file final dari Drive. Distribution memakainya untuk upload.</div>
                </div>
                <div className="field">
                  <label>
                    Link Post{noteBtn('post_url')}
                    {isUrl(form.post_url) && (
                      <a className="open-link" href={form.post_url.trim()} target="_blank" rel="noopener noreferrer">Buka ↗</a>
                    )}
                  </label>
                  <input
                    value={form.post_url}
                    disabled={readOnly}
                    onChange={(e) => setForm({ ...form, post_url: e.target.value })}
                    placeholder="https://www.tiktok.com/@akun/video/…"
                  />
                  <div className="hint">Diisi Distribution setelah konten benar-benar tayang. Dipakai sebagai bukti tayang &amp; penghubung ke data SIGMA.</div>
                </div>
                <label className="check-row">
                  <input type="checkbox" checked={form.potensi_fyp} disabled={readOnly} onChange={(e) => setForm({ ...form, potensi_fyp: e.target.checked })} />
                  Potensi FYP — sinyal ke tim Ads
                </label>
              </div>
            </div>
            {/* Footer tinggal keterangan singkat — tombolnya sudah pindah ke
                header supaya tidak perlu scroll. */}
            <div className="modal-foot">
              <span className="foot-note">
                {readOnly
                  ? 'Mode lihat — tahap ini dikelola tim lain.'
                  : editing
                    ? 'Perubahan tersimpan setelah klik Simpan di atas. Tutup dengan ✕ untuk membatalkan.'
                    : <>Konten akan masuk kolom <b>{editingDef.label}</b>.</>}
              </span>
            </div>
          </div>
          {noteSidePanel()}
          </div>
        </div>
      )}

      {/* Menu klik-kanan / tekan-tahan pada baris */}
      {ctxMenu && (() => {
        const row = ctxMenu.row;
        const hasCaption = !!(row.caption || row.hashtags);
        /**
         * Klik kanan DI DALAM baris yang sedang tercentang berarti "yang
         * tercentang semua". Klik kanan di baris lain berarti baris itu saja —
         * kalau tidak, orang yang cuma mau menyalin satu brief malah membawa
         * pilihan lama yang sudah dia lupakan.
         */
        const idsTautan = selected.length > 0 && selected.indexOf(row.id) !== -1
          ? selected
          : [row.id];
        const ic = (d: string) => (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={d} />
          </svg>
        );
        return (
          <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 79 }}
            onMouseDown={() => setCtxMenu(null)}
            onTouchStart={() => setCtxMenu(null)}
            onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null); }}
          />
          <div
            /**
             * Menu diukur SETELAH terpasang, lalu digeser kalau melewati tepi
             * bawah layar. Dengan begitu berapa pun item yang muncul — dan
             * jumlahnya memang berubah menurut wewenang — item terakhir
             * (biasanya Hapus) tidak pernah terpotong.
             */
            ref={(el) => {
              if (!el) return;
              const r = el.getBoundingClientRect();
              const lewat = r.bottom - (window.innerHeight - 8);
              if (lewat > 0) el.style.top = Math.max(8, r.top - lewat) + 'px';
              // Menu lebih tinggi dari layarnya sendiri — biar bisa digulir
              // daripada ada item yang tidak mungkin dijangkau.
              if (r.height > window.innerHeight - 16) {
                el.style.top = '8px';
                el.style.maxHeight = (window.innerHeight - 16) + 'px';
                el.style.overflowY = 'auto';
              }
            }}
            style={{
              position: 'fixed', left: ctxMenu.x, top: ctxMenu.y, width: 232, zIndex: 80,
              background: 'var(--raised)', border: '1px solid var(--border)',
              borderRadius: 10, padding: 5,
              boxShadow: '0 14px 36px rgba(0,0,0,.55)',
            }}
          >
            <div style={{ padding: '5px 10px 7px', borderBottom: '1px solid var(--border)', marginBottom: 4 }}>
              <div style={{ fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {plainTitle(row.title) || '(tanpa judul)'}
              </div>
              <div className="sub" style={{ fontSize: 11 }}>{accName(row.account_id)}</div>
            </div>

            <CtxItem
              label="Buka detail"
              icon={ic('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z')}
              onPick={() => { setCtxMenu(null); openEdit(row); }}
            />
            <CtxItem
              label={hasCaption ? 'Salin caption + hashtag' : 'Caption masih kosong'}
              disabled={!hasCaption}
              icon={ic('M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM5 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1')}
              onPick={() => { setCtxMenu(null); copyRowCaption(row); }}
            />
            <CtxItem
              label={
                tautanBusy
                  ? 'Membuat tautan…'
                  : (idsTautan.length > 1
                    ? `Salin tautan ${idsTautan.length} brief terpilih`
                    : 'Salin tautan brief ini')
              }
              disabled={tautanBusy}
              icon={ic('M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7')}
              onPick={() => { setCtxMenu(null); buatTautan(idsTautan); }}
            />
            <CtxItem
              label="Duplikat ke platform lain"
              icon={ic('M9 9h12v12H9zM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1')}
              onPick={() => { setCtxMenu(null); openDup([row]); }}
            />
            {/* Pindah project = perubahan struktural, bukan penggarapan konten.
                Digerbangi izin yang sama dengan policy contents_update di
                database (konten_pindah_bebas), supaya tidak ada tombol yang
                muncul lalu ditolak diam-diam. */}
            {canAcc && (
              <CtxItem
                label={
                  idsTautan.length > 1
                    ? `Pindahkan ${idsTautan.length} brief ke project lain`
                    : 'Pindahkan ke project lain'
                }
                icon={ic('M3 7h6l2 2h10v9a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 3l4 4-4 4')}
                onPick={() => { setCtxMenu(null); setPindahTujuan(''); setPindahIds(idsTautan); }}
              />
            )}
            <CtxItem
              label="Buka Link Post"
              disabled={!isUrl(row.post_url)}
              icon={ic('M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3')}
              onPick={() => {
                setCtxMenu(null);
                if (row.post_url) window.open(row.post_url.trim(), '_blank', 'noopener');
              }}
            />
            <CtxItem
              label="Buka Link Drive"
              disabled={!isUrl(row.asset_url)}
              icon={ic('M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3')}
              onPick={() => {
                setCtxMenu(null);
                if (row.asset_url) window.open(row.asset_url.trim(), '_blank', 'noopener');
              }}
            />
            {canDelete && (
              <>
                <div style={{ height: 1, background: 'var(--border)', margin: '4px 0' }} />
                <CtxItem
                  label="Hapus konten"
                  danger
                  icon={ic('M3 6h18M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m5 5v6m4-6v6')}
                  onPick={() => { setCtxMenu(null); setDelErr(''); setDelRow(row); }}
                />
              </>
            )}
          </div>
          </>
        );
      })()}

      {/* Cadangan kalau browser menolak clipboard — alamatnya tetap harus
          bisa diambil, bukan hilang bersama toast yang gagal. */}
      {tautanManual && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && setTautanManual(null)}>
          <div className="modal" style={{ maxWidth: 480 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: 'var(--accent)' }} />
                  Tautan brief
                </div>
                <div className="modal-title">Salin manual</div>
                <div className="modal-sub">
                  Browser menolak akses clipboard. Tautannya sudah jadi — blok teksnya lalu tekan Ctrl+C.
                </div>
              </div>
              <button className="btn ghost modal-close" onClick={() => setTautanManual(null)}>✕</button>
            </div>
            <div style={{ padding: '4px 24px 20px' }}>
              <div className="field">
                <label>Berisi {tautanManual.jumlah} brief</label>
                <input
                  readOnly
                  value={tautanManual.url}
                  onFocus={(e) => e.currentTarget.select()}
                  autoFocus
                  style={{ width: '100%', fontFamily: 'var(--mono)', fontSize: 12 }}
                />
              </div>
              <p className="hint" style={{ marginTop: 10 }}>
                Tempel di kolom <b>Link hasil pengerjaan</b> pada pengajuan lembur.
                Yang membukanya hanya melihat brief yang memang boleh dia lihat.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Duplikat konten ke platform lain */}
      {dupRows && dupRows.length > 0 && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && !dupBusy && setDupRows(null)}>
          <div className="modal" style={{ maxWidth: 460 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: 'var(--accent)' }} />
                  Duplikat konten
                </div>
                <div className="modal-title">Tayangkan juga di platform lain</div>
                <div className="modal-sub">
                  Tiap platform jadi barisnya sendiri, jadi caption &amp; jadwalnya tetap bisa dibedakan.
                </div>
              </div>
              <button className="btn ghost modal-close" disabled={dupBusy} onClick={() => setDupRows(null)}>✕</button>
            </div>

            <div style={{ padding: '4px 24px 0' }}>
              <div className="field">
                <label>Konten yang disalin</label>
                <div className="status-chip" style={{ ['--sc' as never]: 'var(--accent)', maxWidth: '100%' }}>
                  <span className="sq" style={{ background: 'var(--accent)' }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {dupRows.length === 1
                      ? (plainTitle(dupRows[0].title) || '(tanpa judul)')
                      : `${dupRows.length} konten terpilih`}
                  </span>
                </div>
              </div>

              <div className="field">
                <label>Pilih platform tujuan</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
                  {PLATFORMS.map((pf) => {
                    const already = dupRows.length === 1 && dupRows[0].platform === pf.key;
                    const picked = dupTargets.includes(pf.key);
                    return (
                      <button
                        key={pf.key}
                        type="button"
                        disabled={already || dupBusy}
                        title={already ? 'Konten ini sudah di platform tersebut' : undefined}
                        onClick={() => setDupTargets((t) =>
                          t.includes(pf.key) ? t.filter((x) => x !== pf.key) : [...t, pf.key])}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 7,
                          padding: '6px 12px',
                          borderRadius: 999,
                          border: '1px solid ' + (picked ? pf.color : 'var(--border)'),
                          background: picked ? pf.color + '1f' : 'transparent',
                          color: already ? 'var(--text-3)' : picked ? pf.color : 'var(--text)',
                          fontWeight: picked ? 600 : 400,
                          fontSize: 13,
                          cursor: already ? 'not-allowed' : 'pointer',
                          opacity: already ? 0.45 : 1,
                        }}
                      >
                        <span style={{
                          width: 8, height: 8, borderRadius: 999,
                          background: pf.color, flexShrink: 0, opacity: already ? 0.5 : 1,
                        }} />
                        {pf.label}{already ? ' (sudah)' : ''}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="hint" style={{ marginTop: 10 }}>
                <b>Ikut disalin:</b> brief, caption, hashtag, kategori, link drive, PIC, tanggal tayang.<br />
                <b>Tidak disalin:</b> Link Post &amp; Kode Ads — keduanya selalu beda per platform.
                {dupRows.length > 1 && <><br />Konten yang sudah berada di platform tujuan akan dilewati otomatis.</>}
              </div>

              {dupErr && <p className="error-msg" style={{ marginTop: 10 }}>{dupErr}</p>}
            </div>

            <div className="modal-foot">
              <span className="foot-note">
                {dupTargets.length > 0
                  ? `Sampai ${dupTargets.length * dupRows.length} baris baru akan dibuat.`
                  : 'Pilih minimal satu platform.'}
              </span>
              <div className="right">
                <button className="btn" disabled={dupBusy} onClick={() => setDupRows(null)}>Batal</button>
                <button
                  className="btn primary"
                  disabled={dupBusy || dupTargets.length === 0}
                  onClick={runDuplicate}
                >
                  {dupBusy ? 'Menduplikat…' : 'Duplikat'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Konfirmasi tolak request — dulu window.confirm yang diblokir browser */}
      {rejReq && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && !reqBusy && setRejReq(null)}>
          <div className="modal" style={{ maxWidth: 420 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: 'var(--amber)' }} />
                  Tolak request
                </div>
                <div className="modal-title">Tolak &ldquo;{rejReq.title}&rdquo;?</div>
                <div className="modal-sub">
                  Request ditandai ditolak dan tidak lagi muncul di daftar yang perlu ditindak.
                </div>
              </div>
              <button className="btn ghost modal-close" disabled={!!reqBusy} onClick={() => setRejReq(null)}>&#10005;</button>
            </div>
            <div style={{ padding: '18px 24px 4px' }}>
              <div
                style={{
                  background: 'color-mix(in srgb, var(--amber) 10%, transparent)',
                  borderLeft: '2px solid var(--amber)',
                  borderRadius: '0 6px 6px 0',
                  padding: '9px 12px',
                  fontSize: 11.5, lineHeight: 1.55, color: 'var(--text-2)',
                }}
              >
                Requestnya <b style={{ color: 'var(--text)' }}>tidak terhapus</b> — hanya berganti status,
                jadi pengajunya tetap bisa melihat bahwa requestnya sudah ditindak.
              </div>
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" disabled={!!reqBusy} onClick={() => setRejReq(null)}>Batal</button>
                <button className="btn primary" disabled={!!reqBusy} onClick={confirmRejectRequest}>
                  {reqBusy ? 'Menolak\u2026' : 'Tolak request'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Konfirmasi hapus konten — dipicu dari ikon sampah di kartu Board */}
      {/* ---- Pindahkan brief ke project lain ---- */}
      {pindahIds && rencanaPindah && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && !pindahBusy && setPindahIds(null)}>
          <div className="modal" style={{ maxWidth: 460 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow"><span className="sq" style={{ background: 'var(--accent)' }} />Pindah project</div>
                <div className="modal-title">
                  {rencanaPindah.isi.length > 1
                    ? `Pindahkan ${rencanaPindah.isi.length} brief`
                    : 'Pindahkan 1 brief'}
                </div>
                <div className="modal-sub">
                  {rencanaPindah.isi.length === 1
                    ? plainTitle(rencanaPindah.isi[0].title) || '(tanpa judul)'
                    : 'Judulnya, caption, link, dan PIC tidak berubah.'}
                </div>
              </div>
              <button className="btn ghost modal-close" disabled={pindahBusy} onClick={() => setPindahIds(null)}>&#10005;</button>
            </div>

            <div style={{ padding: '16px 24px' }}>
              <div className="field">
                <label>Project tujuan</label>
                <select
                  value={pindahTujuan}
                  disabled={pindahBusy}
                  onChange={(e) => setPindahTujuan(e.target.value)}
                >
                  <option value="">— pilih project —</option>
                  {projectTujuan.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </div>

              {rencanaPindah.asalVertical.length > 1 && (
                <p className="hint" style={{ color: 'var(--amber)', marginTop: 8 }}>
                  Brief yang dipilih berasal dari lebih dari satu unit bisnis. Pastikan project
                  tujuannya memang benar.
                </p>
              )}

              {rencanaPindah.tujuan && (rencanaPindah.katHilang > 0 || rencanaPindah.akunHilang > 0) && (
                <p className="hint" style={{ color: 'var(--amber)', marginTop: 10 }}>
                  Yang ikut dikosongkan karena tidak berlaku di project tujuan:
                  {rencanaPindah.katHilang > 0 && <> <b>{rencanaPindah.katHilang} kategori</b></>}
                  {rencanaPindah.katHilang > 0 && rencanaPindah.akunHilang > 0 && ' dan'}
                  {rencanaPindah.akunHilang > 0 && <> <b>{rencanaPindah.akunHilang} akun</b></>}.
                  {' '}Tinggal diisi ulang setelah pindah.
                </p>
              )}

              {rencanaPindah.tujuan && rencanaPindah.katHilang === 0 && rencanaPindah.akunHilang === 0 && (
                <p className="hint" style={{ color: 'var(--green)', marginTop: 10 }}>
                  Kategori dan akunnya tetap berlaku di project tujuan — tidak ada yang hilang.
                </p>
              )}

              <p className="hint" style={{ marginTop: 10 }}>
                Kategori terikat per project, dan akun media hanya berlaku di projectnya sendiri
                (kecuali ditandai <b>akun umum</b>). Yang tidak berlaku dikosongkan supaya tidak
                ada baris yang menunjuk data project lain. Perpindahan ini tercatat di Log Aktivitas.
              </p>
            </div>

            <div className="modal-foot">
              <div className="right">
                <button className="btn" disabled={pindahBusy} onClick={() => setPindahIds(null)}>Batal</button>
                <button
                  className="btn primary"
                  disabled={pindahBusy || !rencanaPindah.tujuan}
                  onClick={applyPindahProject}
                >
                  {pindahBusy ? 'Memindahkan…' : 'Pindahkan'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {delRow && (
        <div className="overlay" onClick={(e) => e.target === e.currentTarget && !delBusy && setDelRow(null)}>
          <div className="modal" style={{ maxWidth: 420 }}>
            <div className="modal-head">
              <div>
                <div className="modal-eyebrow">
                  <span className="sq" style={{ background: 'var(--red)' }} />
                  Hapus konten
                </div>
                <div className="modal-title">Hapus konten ini?</div>
                <div className="modal-sub">
                  Tindakan ini permanen — catatan &amp; riwayat konten ikut terhapus dan tidak bisa dikembalikan.
                </div>
              </div>
              <button className="btn ghost modal-close" disabled={delBusy} onClick={() => setDelRow(null)}>✕</button>
            </div>
            <div style={{ padding: '4px 24px 0' }}>
              <div
                className="status-chip"
                style={{ ['--sc' as never]: statusDef(delRow.status).color, maxWidth: '100%' }}
              >
                <span className="sq" style={{ background: statusDef(delRow.status).color }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {delRow.title.replace(/\*\*/g, '').split('\n')[0] || '(tanpa judul)'}
                </span>
              </div>
              <div className="hint" style={{ marginTop: 8 }}>
                {accName(delRow.account_id)} · {statusDef(delRow.status).label}
              </div>
              {delErr && <p className="error-msg" style={{ marginTop: 10 }}>{delErr}</p>}
            </div>
            <div className="modal-foot">
              <div className="right">
                <button className="btn" disabled={delBusy} onClick={() => setDelRow(null)}>Batal</button>
                <button
                  className="btn danger"
                  disabled={delBusy}
                  onClick={confirmDeleteRow}
                  style={{ background: 'var(--red)', borderColor: 'var(--red)', color: '#fff' }}
                >
                  {delBusy ? 'Menghapus…' : 'Hapus permanen'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}