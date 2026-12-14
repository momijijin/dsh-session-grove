# dsh-session-grove — Grup Bebas

[English](../../README.md) · [简体中文](../../README.zh.md) · **Bahasa Indonesia**

`dsh-session-grove` menambahkan lapisan pengelompokan bebas pada sidebar DSH Desktop. Anda dapat memasukkan sesi dari berbagai ruang kerja ke dalam grup yang sama **tanpa mengubah** keanggotaan ruang kerja resmi, log sesi, maupun berkas `workspace.json`; plugin menyimpan catatan pengelompokan secara terpisah.

## Pemasangan

Pasang `dsh-session-grove` melalui **DSH Plugin Marketplace (dshmarket)** atau lewat CLI:

```bash
dsh plugin add dsh-session-grove
```

Mulai ulang DSH Desktop saat diminta oleh host. Pembaruan dari identitas paket lama `dsh-session-groups` tidak memigrasikan data secara otomatis — lihat [panduan migrasi](../MIGRATION-0.4.md).

## Fitur utama

- **Grup bertingkat bebas & seret-lepas**: beralih dengan mudah antara tampilan ruang kerja resmi dan Grup Bebas; mendukung hingga 8 tingkat grup bersarang, ubah urutan dan induk lewat seret-lepas (termasuk memindahkan kembali ke tingkat akar), ikon, warna preset/kustom, lipat cabang, serta ubah lebar sidebar.
- **Pengelolaan sesi lintas ruang kerja**: kelompokkan sesi dari berbagai ruang kerja, buat sesi baru langsung di dalam grup, ubah nama, arsipkan, buat fork, dan salin Session ID; dilengkapi pencarian berdasarkan judul, ruang kerja, atau jalur grup serta penghitung status pada header.
- **Pembekuan arsip**: status arsip terpisah untuk sesi dan grup; mengarsipkan grup membekukan seluruh subpohonnya menjadi hanya-baca secara struktural sementara sesi di dalamnya tetap dapat dibuka.
- **Multi-profil dengan pratinjau perbedaan**: simpan beberapa konfigurasi grup bernama, tinjau pratinjau perbedaan hanya-baca sebelum berpindah, batalkan perpindahan, dan arsipkan profil yang tidak dipakai.
- **Atur Cerdas AI (opsional, nonaktif secara bawaan)**: hanya menggunakan `ctx.llm` milik host; pohon kandidat bertingkat dengan virtualisasi untuk daftar besar, mode Cepat/Mendalam dengan konkurensi dapat diatur (`1..8`), bilah konfirmasi estimasi yang disematkan, pratinjau yang dapat diedit dengan virtualisasi, pemilih target sesuai kebutuhan, penggabungan dua langkah yang aman, penerapan terlindungi, dan pembatalan ketat (Undo).
- **19 bahasa bawaan & halaman detail terlokalisasi**: seluruh 19 kamus antarmuka dibundel secara sinkron dan mengikuti bahasa host secara langsung, lengkap dengan 19 README bahasa asli.

## Kompatibilitas & data

- **Rentang kompatibilitas DSH**: `>=0.2.0-rc.2 <0.4.0`, mendukung **DeepSeek Harness resmi `0.3.0-rc.1`** dan **`DSH NEXT 2.0.27-next`**, serta host `0.2.x` yang telah terverifikasi.
- **Data & cadangan**: data grup disimpan di `<dshHome>/storages/` dengan cadangan `.bak` dan pemulihan atomik. Data ruang kerja dan log sesi resmi tidak pernah ditulis ulang; mencopot plugin tetap mempertahankan data grup Anda.
- **Konfigurasi & kontrol AI**: semua sakelar opsional (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) dan alat `session_grove_control` nonaktif secara bawaan; tindakan destruktif memerlukan konfirmasi eksplisit.

## Dokumentasi

- [Panduan bergambar (Bahasa Mandarin)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Indeks dokumentasi](../INDEX.md) · [Matriks kompatibilitas](../COMPATIBILITY.md) · [Internasionalisasi (i18n)](../I18N.md) · [Arsitektur](../ARCHITECTURE.md) · [Panduan migrasi](../MIGRATION-0.4.md)
- Lisensi: MIT
