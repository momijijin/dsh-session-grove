# dsh-session-grove — Serbest Gruplar

[English](../../README.md) · [简体中文](../../README.zh.md) · **Türkçe**

`dsh-session-grove`, DSH Desktop kenar çubuğuna esnek bir gruplama katmanı ekler. Farklı çalışma alanlarındaki oturumları, resmî çalışma alanı üyeliklerini, günlüklerini veya `workspace.json` dosyasını **değiştirmeden** aynı grupta toplayabilirsiniz; eklenti kendi grup kayıtlarını ayrı tutar.

## Kurulum

`dsh-session-grove` eklentisini **DSH Eklenti Mağazası (dshmarket)** üzerinden veya CLI ile kurun:

```bash
dsh plugin add dsh-session-grove
```

Ana uygulama istediğinde DSH Desktop'ı yeniden başlatın. Eski `dsh-session-groups` paket kimliğinden geçişte veriler otomatik taşınmaz; ayrıntılar için [geçiş rehberine](../MIGRATION-0.4.md) bakın.

## Temel özellikler

- **Serbest iç içe gruplar ve sürükle-bırak**: resmî çalışma alanı görünümü ile Serbest Gruplar arasında kolayca geçiş yapın; 8 düzeye kadar iç içe gruplama, sürükleyerek sıralama ve üst grup değiştirme (kök düzeye taşıma dâhil), simge ve renk seçimi, daraltma ve kenar çubuğu genişlik ayarı sunar.
- **Çalışma alanları arası oturum yönetimi**: farklı çalışma alanlarındaki oturumları aynı grupta toplayın, grup içinde yeni oturum oluşturun, yeniden adlandırın, arşivleyin, çatallayın (fork) veya Session ID kopyalayın; başlık, çalışma alanı ve grup yoluna göre arama ile üst bilgi durum sayaçları içerir.
- **Arşiv kilidi**: oturumlar ve gruplar için bağımsız arşiv durumları sunar; bir grubu arşivlemek tüm alt ağacını yapısal olarak salt okunur hâle getirir, ancak içindeki oturumlar açılmaya devam edebilir.
- **Çoklu profil ve fark önizlemesi**: adlandırılmış birden fazla grup düzeni saklayın, geçiş yapmadan önce salt okunur fark önizlemesini inceleyin, geçişi geri alın veya kullanılmayan profilleri arşivleyin.
- **Yapay zekâ ile Akıllı Düzenleme (isteğe bağlı, varsayılan kapalı)**: yalnızca ana uygulamanın `ctx.llm` arayüzünü kullanır; büyük listeler için sanallaştırılmış aday ağacı, yapılandırılabilir eşzamanlılık (`1..8`) ile Hızlı/Derin modları, sabitlenmiş tahmin onayı, isteğe bağlı hedef seçici ve güvenli iki adımlı birleştirme içeren düzenlenebilir sanallaştırılmış önizleme, korumalı uygulama ve kesin geri alma sağlar.
- **19 yerleşik dil ve yerelleştirilmiş ayrıntı sayfaları**: tüm 19 arayüz dili tek pakete senkron olarak gömülüdür ve ana uygulamanın dilini canlı olarak izler; her dil için yerel README sayfası bulunur.

## Uyumluluk ve veriler

- **DSH uyumluluk aralığı**: `>=0.2.0-rc.2 <0.4.0` — resmî **DeepSeek Harness `0.3.0-rc.2`** ve **`DSH NEXT 2.0.28-next`** sürümleri ile doğrulanmış `0.2.x` sürümlerini destekler.
- **Veri ve yedekleme**: grup kayıtları `<dshHome>/storages/` altında `.bak` yedekleri ve atomik kurtarma ile saklanır. Resmî çalışma alanı ve oturum verilerine asla yazılmaz; eklenti kaldırıldığında grup verileriniz korunur.
- **Yapılandırma ve yapay zekâ denetimi**: tüm isteğe bağlı anahtarlar (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) ve `session_grove_control` aracı varsayılan olarak kapalıdır; yıkıcı işlemler açık onay gerektirir.

## Belgeler

- [Resimli kullanım kılavuzu (Çince)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Belge dizini](../INDEX.md) · [Uyumluluk matrisi](../COMPATIBILITY.md) · [Yerelleştirme (i18n)](../I18N.md) · [Mimari](../ARCHITECTURE.md) · [Geçiş rehberi](../MIGRATION-0.4.md)
- Lisans: MIT
