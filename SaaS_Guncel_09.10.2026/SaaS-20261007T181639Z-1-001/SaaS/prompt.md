Bu Node.js + Prisma + PostgreSQL backend projesine mevcut yapıyı ve çalışan hiçbir endpoint'i bozmadan **Odoo 18 Community (Headless ERP)** entegrasyonu eklemeni istiyorum.

### 1. ÖNCE PROJEYİ ANALİZ ET (KOD YAZMADAN ÖNCE)
Değişiklik yapmadan önce şu dosyaları incele ve projenin mevcut mimarisine (CommonJS vs ESM, klasör yapısı, hata yönetimi, admin auth middleware'leri, Prisma model/alan isimleri) birebir uyum sağla:
- `package.json`
- `prisma/schema.prisma`
- Sipariş oluşturma (checkout / order create) controller ve route dosyaları
- Ürün (Product) ve Müşteri/Kullanıcı (User/Customer/Dealer) modelleri
- Mevcut admin route yapısı ve yetkilendirme (auth/admin) middleware'i

### 2. KESİN KURALLAR VE GÜVENLİK SINIRLARI
- **Sadece backend üzerinde çalış:** Frontend dosyalarına kesinlikle dokunma; Odoo anahtarlarını veya URL'ini frontend'e sızdıracak hiçbir şey ekleme.
- **`.env` dosyasına dokunma:** `ODOO_URL`, `ODOO_DB`, `ODOO_USER`, `ODOO_API_KEY` değişkenleri `.env` içinde zaten tanımlı. Gizli anahtarları loglara yazdırma.
- **Harici paket ekleme:** XML-RPC kütüphanesi kurma. Node.js'in yerleşik `fetch` API'sini kullanarak Odoo'nun `/jsonrpc` ucuna istek at.
- **Sipariş akışını asla bloklama (Fail-Safe):** Ubuntu üzerindeki Odoo sunucusu kapalı, yavaş veya erişilemez olsa bile müşterinin siparişi Prisma'ya sorunsuz kaydedilmeli ve frontend'e her zamanki başarılı yanıt dönmelidir. Tüm Odoo isteklerinde makul bir zaman aşımı (ör. `AbortSignal.timeout(8000)`) kullan.
- **Yıkıcı veritabanı komutu çalıştırma:** `prisma migrate reset` veya mevcut veriyi silecek hiçbir komut kullanma.
- **Odoo 18 uyumluluğu:** Odoo 18'de stoklu ürünler `type: 'consu'` ve `is_storable: true` alanlarıyla oluşturulur (`type: 'product'` kullanma, Odoo 18'de hata verir).

### 3. YAPILACAKLAR

#### A. Prisma Şema Güncellemesi (`prisma/schema.prisma`)
Projendeki gerçek model isimlerini tespit ederek (tahmin etme, şemadan oku) ilgili modellere yalnızca opsiyonel alanlar ekle:
- Müşteri / Bayi modeline: `odooPartnerId Int?`
- Ürün modeline: `odooProductId Int?`
- Sipariş modeline:
  - `odooOrderId Int?`
  - `odooSyncStatus String?` (ör: `PENDING`, `SYNCED`, `FAILED`)
  - `odooSyncError String?`

Ardından şema değişikliğinin mevcut verileri koruyarak uygulanması için `npx prisma db push` ve `npx prisma generate` komutlarını çalıştır (veya bana onay için sun).

#### B. Modüler Odoo Servisi (`services/odooService.js` veya projenin servis düzenine uygun dosya)
Aşağıdaki fonksiyonları temiz, okunabilir ve hataya dayanıklı şekilde yaz:
1. `isOdooConfigured()`: Gerekli 4 ortam değişkeni yoksa sessizce devre dışı kalmasını sağlayan kontrol.
2. `jsonRpc(service, method, args)`: `ODOO_URL` sonundaki olası `/` karakterini temizleyen, 8 saniye timeout'lu, HTTP ve Odoo `data.error` kontrollerini yapan temel istemci.
3. `authenticate()`: `common.authenticate` çağrısıyla UID dönen ve gereksiz tekrarları önlemek için UID'yi kısa süreli bellekte (cache) tutan fonksiyon.
4. `executeKw(model, method, args, kwargs)`: `object.execute_kw` çalıştırıcısı.
5. `healthCheck()`: Odoo bağlantısını test edip `{ ok, uid, error }` döndüren fonksiyon.
6. `ensureOdooPartner({ name, email, phone })`: E-posta ile `res.partner` arar; yoksa oluşturup ID döner.
7. `ensureOdooProduct({ name, oemCode, price })`: Ürünü OEM/SKU koduna (`default_code`) göre `product.product` içinde arar; yoksa Odoo 18 formatında (`type: 'consu'`, `is_storable: true`, `default_code`, `list_price`) oluşturup ID döner.
8. `createOdooSaleOrder({ orderNumber, customer, items })`:
   - **Idempotent olsun:** Aynı `client_order_ref` (bizim sipariş numaramız/ID'miz) ile Odoo'da zaten kayıtlı bir `sale.order` varsa ikinci kez oluşturmasın, mevcut kaydın ID'sini dönsün.
   - Cari ve ürün satırlarını eşleştirip `sale.order` oluştursun.
9. `fetchOdooStocks()`: `default_code` alanı dolu olan `product.product` kayıtlarının `id`, `default_code`, `qty_available`, `list_price` alanlarını çeksin.

#### C. Sipariş Oluşturma (Checkout) Akışına Enjeksiyon
Mevcut sipariş oluşturma endpoint'inde:
1. Sipariş Prisma'da başarıyla oluşturulduktan hemen sonra (mevcut transaction'ı bozmadan), `isOdooConfigured()` true ise Odoo aktarımını `try/catch` içinde çalıştır.
2. Başarılı olursa Prisma'daki siparişi `odooOrderId`, `odooSyncStatus: 'SYNCED'`, `odooSyncError: null` ile güncelle.
3. Hata olursa hatayı logla, siparişi `odooSyncStatus: 'FAILED'` ve kısa hata mesajıyla (`odooSyncError`) güncelle; ancak müşteriye dönen HTTP yanıtını kesinlikle bozma.

#### D. Admin ERP Endpoint'leri (Mevcut admin auth middleware'i ile korumalı)
Projenin mevcut admin rota yapısına uygun şekilde şu 3 endpoint'i ekle:
1. `GET /api/admin/odoo/health`: Odoo bağlantı durumunu ve UID bilgisini döner.
2. `POST /api/admin/odoo/sync-stock`: Odoo'dan stokları çeker, Prisma'daki ürünlerin OEM/SKU alanıyla (şemadaki gerçek alan adını kullan) eşleşenlerin stok miktarını (negatifse 0 yaparak) ve `odooProductId` alanını günceller. Yanıt olarak `{ totalOdooProducts, updatedCount, skippedCount }` döner.
3. `POST /api/admin/odoo/orders/:id/sync`: Daha önce Odoo'ya aktarılamamış (`FAILED` veya `odooOrderId: null`) bir siparişi manuel olarak tekrar Odoo'ya göndermeyi dener ve sonucu döner.

### 4. BİTİŞ VE DOĞRULAMA RAPORU
İşlemi tamamladıktan sonra bana kısa ve net bir rapor ver:
1. Değiştirilen ve yeni eklenen tüm dosyaların listesi.
2. Prisma'da eşleştirdiğin gerçek model ve alan isimleri (özellikle ürün OEM/SKU alanı ve stok alanı).
3. Eklenen 3 admin endpoint'inin tam URL yolları ve test için örnek istek komutları.
4. Mevcut backend'i çalıştırdığında herhangi bir syntax/import hatası olmadığının teyidi.