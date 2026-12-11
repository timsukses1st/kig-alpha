/**
 * Penanda versi build Alpha.
 *
 * Kenapa file ini ada
 * -------------------
 * Kalau build Vercel GAGAL, Vercel tidak menurunkan situsnya. Dia tetap
 * menyajikan deployment hijau yang terakhir berhasil. Akibatnya situs terbuka
 * normal, login jalan, datanya benar, semua layar hidup — dan satu-satunya
 * gejala adalah "fitur barunya kok belum ada". Tanpa penanda, tidak ada cara
 * membedakan "fiturnya belum jadi" dari "buildnya merah, yang tampil masih
 * versi lama".
 *
 * Nomor di bawah ini ikut terbawa ke dalam bundel JavaScript. Jadi angka yang
 * tampil di kaki sidebar adalah angka dari build yang SEDANG DISAJIKAN —
 * bukan angka dari commit terakhir di GitHub.
 *
 * Aturannya cuma satu: setiap kali ada berkas dikirim untuk di-deploy,
 * VERSI di sini WAJIB dinaikkan dan nomornya disebut waktu berkasnya dikirim.
 * Setelah deploy: hard refresh (Ctrl+Shift+R), lihat kiri-bawah, bandingkan.
 * Sama = deploy masuk. Beda = buka Vercel → Deployments → cek Build Logs.
 */

/** Nomor build. WAJIB naik setiap kirim berkas untuk deploy. */
export const VERSI = 'v15';

/** Tanggal build ini disiapkan. Ditampilkan di samping nomor. */
export const VERSI_TANGGAL = '11 Desember 2026';

/**
 * Isi build ini — muncul sebagai tooltip saat kursor diarahkan ke nomornya.
 */
export const VERSI_ISI = [
  'Log Aktivitas: ada saringan bulan, bisa melihat lebih jauh dari 4 hari',
  'Log Aktivitas: tombol "Muat lebih banyak" untuk kejadian yang lebih lama',
  'Log Aktivitas: gagal muat tidak lagi terbaca sebagai "belum ada aktivitas"',
  'Notifikasi: gagal muat tidak lagi membuat lonceng terlihat bersih',
  'Notifikasi: "Tandai semua terbaca" dikunci ke akun sendiri',
  'Ekspor: berkas tidak lagi berhenti di 1.000 baris, ditarik sampai habis',
  'Ekspor: baris diurutkan dari yang terbaru',
  'Ekspor: sheet Budget disaring & diurut pakai Tanggal pengajuan, bukan tanggal input',
  'Ekspor: sheet Budget punya kolom Tanggal Pengajuan',
  'Kelola Akses: keterangan KIG dibetulkan — KIG unit sendiri, bukan lintas unit',
  'Lembur & Budget: project wajib diisi, tidak boleh dikosongkan lagi',
  'Board: memilih project hanya menarik konten project itu dari server',
  'Board: angka di tombol bulan ikut project yang dipilih',
  'Board: ganti project otomatis lompat ke bulan yang ada isinya',
  'Board: angka di tombol bulan dihitung database, tidak lagi terpotong 1.000',
  'Board: pilih bulan dulu, yang dimuat hanya bulan itu (pola GME)',
  'Board: saringan "Belum tayang" bekerja di dalam bulan yang dipilih',
  'Board: konten diambil dicicil, tidak lagi sekali tarik 3.023 baris',
  'Board: kalau sebagian gagal, yang sudah masuk tetap ditampilkan',
  'Budget: pengelompokan per bulan / per project (v5)',
  'Budget: kolom Tanggal pengajuan, boleh dimundurkan (v4)',
  'Lembur: daftar per bulan dan Rekap Jam berbentuk kartu (v3)',
];
