'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { initials, type ActivityLog, type Profile } from '@/lib/types';

const STATUS_LABEL: Record<string, string> = {
  ide: 'Ide',
  drafting: 'Drafting',
  review: 'Review',
  siap_upload: 'Siap Upload',
  terjadwal: 'Terjadwal',
  published: 'Published',
  diiklankan: 'Diiklankan',
};

// judul konten sering panjang (bold ** + link) — rapikan untuk log
const cleanTitle = (raw: string | null) => {
  if (!raw) return '';
  const t = raw
    .replace(/\*\*/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > 55 ? t.slice(0, 55).trimEnd() + '…' : t;
};

const cleanDetail = (raw: string | null) => {
  if (!raw) return '';
  return raw.replace(/[a-z_]+/g, (w) => STATUS_LABEL[w] || w);
};

const BADGE: Record<string, string> = {
  membuat: 'BUAT',
  mengubah: 'UPDATE',
  memindahkan: 'STATUS',
  menghapus: 'HAPUS',
  role_change: 'ROLE',
  izin_change: 'IZIN',
};

/** Berapa kejadian yang ditarik sekali muat. */
const BATAS = 200;

/** Nilai penyaring untuk kejadian yang tidak punya pelaku. */
const SISTEM = '__sistem__';

const NAMA_BULAN = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

/** 'YYYY-MM' dari sebuah tanggal, memakai jam setempat (WIB di kantor). */
const kunciBulan = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

/** Bulan sesudahnya, dipakai sebagai batas atas rentang. */
const bulanSetelah = (ym: string) => {
  const t = parseInt(ym.slice(0, 4), 10);
  const b = parseInt(ym.slice(5, 7), 10);
  return b === 12 ? `${t + 1}-01` : `${t}-${String(b + 1).padStart(2, '0')}`;
};

const labelBulan = (ym: string) => {
  const t = ym.slice(0, 4);
  const b = parseInt(ym.slice(5, 7), 10);
  return `${NAMA_BULAN[b - 1]} ${t}`;
};

/**
 * Batas bulan ditulis LENGKAP dengan zona +07:00.
 *
 * `created_at` bertipe timestamptz. Kalau batasnya dikirim tanpa zona,
 * penafsirannya tergantung zona server dan kejadian antara tengah malam
 * WIB sampai jam 7 pagi bisa jatuh ke bulan yang salah. Dengan +07:00
 * ditulis terang-terangan, hasilnya sama di mana pun kodenya berjalan.
 */
const awalBulanWIB = (ym: string) => `${ym}-01T00:00:00+07:00`;

export default function LogView() {
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [orangDaftar, setOrangDaftar] = useState<Profile[]>([]);
  const [orang, setOrang] = useState<string>('all');
  const [bulan, setBulan] = useState<string>('all');
  const [bulanDaftar, setBulanDaftar] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [menambah, setMenambah] = useState(false);
  /** Kejadian lebih lama masih ada di server atau sudah habis. */
  const [habis, setHabis] = useState(false);
  /**
   * Pesan gagal muat.
   *
   * WAJIB ada. Dulu hasil penarikan dipasang dengan `data || []`, sehingga
   * penarikan yang GAGAL (data bernilai null) berubah jadi daftar kosong dan
   * layarnya menulis "Belum ada aktivitas tercatat." — keterangan yang SALAH,
   * bukan sekadar kurang. Sekarang daftar lama dipertahankan dan kegagalannya
   * dikatakan apa adanya.
   */
  const [gagal, setGagal] = useState('');

  /**
   * Daftar orang diambil dari `profiles`, BUKAN dari log yang sedang tampil.
   *
   * Kalau diambil dari log, isinya cuma orang yang kebetulan muncul di 200
   * kejadian terakhir — orang yang aktifnya minggu lalu tidak akan bisa dipilih
   * sama sekali. Padahal justru dia yang biasanya dicari.
   */
  useEffect(() => {
    supabase
      .from('profiles')
      .select('*')
      .order('full_name')
      .then(({ data, error }: { data: unknown; error: unknown }) => {
        // Gagal TIDAK mengosongkan dropdown. Dropdown yang tiba-tiba kosong
        // terbaca seperti "tidak ada siapa-siapa di Alpha".
        if (!error && data) setOrangDaftar(data as Profile[]);
      });
  }, []);

  /**
   * Daftar bulan dibangun dari kejadian TERTUA sampai bulan ini.
   *
   * Cuma satu baris yang ditarik (`limit(1)`), jadi murah. Sengaja tidak
   * memakai fungsi penghitung di database: di sini yang dibutuhkan hanya
   * daftar bulannya, bukan jumlah kejadian per bulan.
   */
  useEffect(() => {
    supabase
      .from('activity_logs')
      .select('created_at')
      .order('created_at', { ascending: true })
      .limit(1)
      .then(({ data, error }: { data: unknown; error: unknown }) => {
        if (error || !data) return;
        const baris = data as { created_at: string }[];
        if (baris.length === 0) return;
        const mulai = new Date(baris[0].created_at);
        const daftar: string[] = [];
        const jalan = new Date(mulai.getFullYear(), mulai.getMonth(), 1);
        const kini = new Date();
        const batas = new Date(kini.getFullYear(), kini.getMonth(), 1);
        // Maju bulan demi bulan, lalu dibalik supaya yang terbaru di atas.
        while (jalan <= batas) {
          daftar.push(kunciBulan(jalan));
          jalan.setMonth(jalan.getMonth() + 1);
        }
        daftar.reverse();
        setBulanDaftar(daftar);
      });
  }, []);

  /**
   * Penyaringan dilakukan di DATABASE, bukan di layar.
   *
   * Kalau disaring di layar, yang tersaring hanya 200 kejadian terakhir milik
   * semua orang — untuk satu orang mungkin cuma tersisa dua tiga baris, dan
   * riwayatnya seolah kosong. Dengan .eq() di query, 200 barisnya benar-benar
   * milik orang yang dipilih.
   *
   * Urutannya dipatok DUA tingkat. `created_at` saja tidak cukup begitu ada
   * tombol "Muat lebih banyak": banyak kejadian berbagi detik yang sama, dan
   * tanpa pemutus seri halaman kedua bisa mengulang baris halaman pertama.
   */
  const susun = useCallback(() => {
    let q = supabase
      .from('activity_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .order('id', { ascending: true });

    if (orang === SISTEM) q = q.is('actor_id', null);
    else if (orang !== 'all') q = q.eq('actor_id', orang);

    if (bulan !== 'all') {
      q = q.gte('created_at', awalBulanWIB(bulan))
           .lt('created_at', awalBulanWIB(bulanSetelah(bulan)));
    }
    return q;
  }, [orang, bulan]);

  const load = useCallback(async () => {
    setLoading(true);
    setGagal('');
    const { data, error } = await susun().range(0, BATAS - 1);
    if (error || !data) {
      // Daftar lama SENGAJA tidak dihapus — lebih baik menampilkan hasil
      // sebelumnya sambil berkata jujur daripada layar kosong yang berbohong.
      setGagal('Log gagal dimuat dari server. Yang tampil mungkin hasil sebelumnya — coba muat ulang halaman.');
      setLoading(false);
      return;
    }
    const baris = data as ActivityLog[];
    setLogs(baris);
    setHabis(baris.length < BATAS);
    setLoading(false);
  }, [susun]);

  useEffect(() => { load(); }, [load]);

  /**
   * Menambah 200 kejadian berikutnya di BAWAH yang sudah ada.
   *
   * Pakai .range() dengan titik mulai = jumlah baris yang sudah di layar.
   * Kalau ada baris yang kebetulan terbawa dua kali (bisa terjadi kalau ada
   * kejadian baru masuk di antara dua klik), id-nya disaring supaya tidak
   * muncul kembar.
   */
  const muatLagi = async () => {
    setMenambah(true);
    setGagal('');
    const { data, error } = await susun().range(logs.length, logs.length + BATAS - 1);
    if (error || !data) {
      setGagal('Gagal menambah kejadian lama. Yang sudah tampil tetap aman — coba lagi sebentar.');
      setMenambah(false);
      return;
    }
    const tambahan = data as ActivityLog[];
    const sudahAda: Record<string, boolean> = {};
    for (let i = 0; i < logs.length; i++) sudahAda[logs[i].id] = true;
    const bersih = tambahan.filter((x) => !sudahAda[x.id]);
    setLogs(logs.concat(bersih));
    setHabis(tambahan.length < BATAS);
    setMenambah(false);
  };

  const namaTerpilih = useMemo(() => {
    if (orang === 'all') return null;
    if (orang === SISTEM) return 'Sistem';
    const p = orangDaftar.find((x) => x.id === orang);
    return p ? (p.full_name || p.email) : 'orang ini';
  }, [orang, orangDaftar]);

  const fmt = (iso: string) => {
    const d = new Date(iso);
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startYest = new Date(startToday); startYest.setDate(startYest.getDate() - 1);
    const time = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    if (d >= startToday) return `Hari ini · ${time}`;
    if (d >= startYest) return `Kemarin · ${time}`;
    return `${d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })} · ${time}`;
  };

  const adaSaringan = orang !== 'all' || bulan !== 'all';

  return (
    <>
      <div className="topbar">
        <div style={{ display: 'flex', alignItems: 'baseline' }}>
          <h2>Log Aktivitas</h2>
          <span className="top-note">
            {loading
              ? 'memuat…'
              : `${logs.length}${habis ? '' : '+'} kejadian`
                + `${namaTerpilih ? ` · ${namaTerpilih}` : ''}`
                + `${bulan !== 'all' ? ` · ${labelBulan(bulan)}` : ''}`}
          </span>
        </div>
        <div className="top-actions">
          <select
            value={bulan}
            onChange={(e) => setBulan(e.target.value)}
            title="Lihat kejadian pada bulan tertentu"
            style={{ minWidth: 150 }}
          >
            <option value="all">Semua bulan</option>
            {bulanDaftar.map((b) => (
              <option key={b} value={b}>{labelBulan(b)}</option>
            ))}
          </select>
          <select
            value={orang}
            onChange={(e) => setOrang(e.target.value)}
            title="Saring log menurut pelakunya"
            style={{ minWidth: 190 }}
          >
            <option value="all">Semua orang</option>
            {orangDaftar.map((p) => (
              <option key={p.id} value={p.id}>
                {(p.full_name || p.email) + (p.is_active ? '' : ' (nonaktif)')}
              </option>
            ))}
            <option value={SISTEM}>— Tanpa pelaku (sistem) —</option>
          </select>
          {adaSaringan && (
            <button className="btn" onClick={() => { setOrang('all'); setBulan('all'); }}>
              Kosongkan
            </button>
          )}
        </div>
      </div>
      <div className="content-area">
        {gagal && (
          <div
            style={{
              background: 'color-mix(in srgb, var(--red) 12%, transparent)',
              borderLeft: '3px solid var(--red)',
              borderRadius: '0 8px 8px 0',
              padding: '10px 13px', marginBottom: 12,
              fontSize: 12.5, lineHeight: 1.55, color: 'var(--text-2)',
            }}
          >
            {gagal}
          </div>
        )}

        {loading ? (
          <p className="empty">Memuat log…</p>
        ) : logs.length === 0 ? (
          /* Kalimat ini sekarang hanya muncul kalau penarikan BERHASIL dan
             hasilnya memang kosong. Waktu gagal, pita merah di atas yang
             bicara dan daftar lama tetap di tempatnya. */
          <p className="empty">
            {bulan !== 'all' && namaTerpilih
              ? `Tidak ada aktivitas ${namaTerpilih} pada ${labelBulan(bulan)}.`
              : bulan !== 'all'
                ? `Tidak ada aktivitas tercatat pada ${labelBulan(bulan)}.`
                : namaTerpilih
                  ? `Belum ada aktivitas tercatat atas nama ${namaTerpilih}.`
                  : 'Belum ada aktivitas tercatat.'}
          </p>
        ) : (
          <div className="feed">
            {logs.map((l) => {
              const actor = l.actor_name || l.actor_email || 'sistem';
              return (
                <div className="feed-item" key={l.id}>
                  <div className="row-avatar">{initials(actor)}</div>
                  <div>
                    <div className="feed-text">
                      {/* Nama pelaku bisa diklik untuk langsung menyaring —
                          lebih cepat daripada mencarinya di dropdown, dan
                          justru begitulah orang biasanya menelusuri log:
                          melihat satu kejadian, lalu ingin lihat sisanya. */}
                      <b
                        onClick={() => l.actor_id && setOrang(l.actor_id)}
                        style={l.actor_id ? { cursor: 'pointer' } : undefined}
                        title={l.actor_id ? `Lihat semua aktivitas ${actor}` : undefined}
                      >
                        {actor}
                      </b>{' '}
                      {l.action}{' '}
                      {l.entity_title && (
                        <span className="obj" title={l.entity_title}>&ldquo;{cleanTitle(l.entity_title)}&rdquo;</span>
                      )}
                      {l.detail && <span className="feed-detail"> — {cleanDetail(l.detail)}</span>}
                    </div>
                    <div className="feed-time">{fmt(l.created_at)}</div>
                  </div>
                  <span className="feed-badge">{BADGE[l.action] || l.entity.toUpperCase()}</span>
                </div>
              );
            })}
          </div>
        )}

        {!loading && logs.length > 0 && (
          habis ? (
            <p className="section-hint" style={{ marginTop: 12 }}>
              Sudah sampai kejadian paling awal
              {namaTerpilih ? ` dari ${namaTerpilih}` : ''}
              {bulan !== 'all' ? ` pada ${labelBulan(bulan)}` : ''}.
            </p>
          ) : (
            <div style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <button className="btn" onClick={muatLagi} disabled={menambah}>
                {menambah ? 'Memuat…' : `Muat ${BATAS} kejadian lebih lama`}
              </button>
              <span className="section-hint" style={{ margin: 0 }}>
                Menampilkan {logs.length} kejadian terbaru. Pilih bulan di atas kalau mau
                langsung melompat ke periode tertentu.
              </span>
            </div>
          )
        )}
      </div>
    </>
  );
}
