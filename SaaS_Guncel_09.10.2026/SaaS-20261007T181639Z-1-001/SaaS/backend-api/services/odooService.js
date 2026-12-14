// ============================================================================
// Multi-Tenant B2B SaaS - Odoo 18 Community (Headless ERP) Entegrasyon Servisi
// Dosya: backend-api/services/odooService.js
// ============================================================================
// - Harici XML-RPC paketi gerektirmez; Node.js yerleşik fetch API + /jsonrpc kullanır.
// - Tüm Odoo çağrıları 8 saniye zaman aşımı (AbortSignal.timeout(8000)) ile korunur.
// - Odoo 18 stoklu ürün standardı: { type: 'consu', is_storable: true }.
// - Gizli anahtarlar (ODOO_API_KEY) hiçbir zaman loglara veya hata mesajlarına yazılmaz.
// ============================================================================

const ODOO_TIMEOUT_MS = 8000;
const UID_CACHE_TTL_MS = 5 * 60 * 1000; // 5 dakika bellek içi UID önbelleği

let uidCache = {
  uid: null,
  cacheKey: null,
  expiresAt: 0
};

/**
 * Ortam değişkenindeki olası baş/son boşlukları ve tırnakları temizler.
 */
function cleanEnvValue(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^["']|["']$/g, '').trim();
}

/**
 * .env / process.env üzerinden Odoo bağlantı ayarlarını okur.
 */
function getOdooConfig() {
  const rawUrl = cleanEnvValue(process.env.ODOO_URL)
    .replace(/\/+$/, '')
    .replace(/\/(web|odoo|jsonrpc)\/?$/i, '')
    .replace(/\/+$/, '');
  const db = cleanEnvValue(process.env.ODOO_DB);
  const user = cleanEnvValue(process.env.ODOO_USER);
  const apiKey = cleanEnvValue(process.env.ODOO_API_KEY);

  return { url: rawUrl, db, user, apiKey };
}

/**
 * Eksik Odoo ortam değişkenlerinin adlarını döner (loglama için; değer/sır içermez).
 */
function getMissingOdooEnvVars() {
  const { url, db, user, apiKey } = getOdooConfig();
  const missing = [];
  if (!url) missing.push('ODOO_URL');
  if (!db) missing.push('ODOO_DB');
  if (!user) missing.push('ODOO_USER');
  if (!apiKey) missing.push('ODOO_API_KEY');
  return missing;
}

/**
 * Odoo create çağrısından dönen int veya [int] sonucunu tekil sayısal ID'ye çevirir.
 */
function normalizeCreatedId(val) {
  if (Array.isArray(val)) {
    return val.length > 0 ? Number(val[0]) : NaN;
  }
  return Number(val);
}

/**
 * Hata mesajlarından ODOO_API_KEY sızıntısını temizler ve makul uzunlukta döndürür.
 */
function sanitizeErrorMessage(err, maxLength = 400) {
  const raw = err && err.message ? String(err.message) : String(err || 'Bilinmeyen Odoo hatası');
  const { apiKey } = getOdooConfig();
  let safe = raw;
  if (apiKey) {
    safe = safe.split(apiKey).join('[REDACTED]');
  }
  if (safe.length > maxLength) {
    safe = safe.slice(0, maxLength - 3) + '...';
  }
  return safe;
}

/**
 * 1. isOdooConfigured()
 * Gerekli 4 ortam değişkeni (ODOO_URL, ODOO_DB, ODOO_USER, ODOO_API_KEY) tanımlıysa true döner.
 */
function isOdooConfigured() {
  const { url, db, user, apiKey } = getOdooConfig();
  return Boolean(url && db && user && apiKey);
}

/**
 * 2. jsonRpc(service, method, args)
 * Odoo /jsonrpc ucuna 8 saniye zaman aşımı ile JSON-RPC 2.0 isteği atar.
 */
async function jsonRpc(service, method, args = []) {
  const { url } = getOdooConfig();
  if (!url) {
    throw new Error('ODOO_URL ortam değişkeni tanımlı değil.');
  }

  const endpoint = `${url}/jsonrpc`;
  const payload = {
    jsonrpc: '2.0',
    method: 'call',
    params: {
      service,
      method,
      args
    },
    id: Date.now()
  };

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(ODOO_TIMEOUT_MS)
    });
  } catch (fetchErr) {
    if (fetchErr && (fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError')) {
      throw new Error(`Odoo sunucusu ${ODOO_TIMEOUT_MS / 1000} saniye içinde yanıt vermedi (zaman aşımı).`);
    }
    const causeDetail = fetchErr && fetchErr.cause
      ? ` (${fetchErr.cause.code || fetchErr.cause.message || String(fetchErr.cause)})`
      : '';
    throw new Error(`Odoo bağlantı hatası: ${sanitizeErrorMessage(fetchErr)}${causeDetail}`);
  }

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(`Odoo HTTP ${response.status} hatası: ${rawText.slice(0, 200)}`);
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch (_) {
    throw new Error(`Odoo geçersiz JSON yanıtı döndü (HTTP ${response.status}).`);
  }

  if (data && data.error) {
    const odooMsg =
      (data.error.data && (data.error.data.message || data.error.data.debug)) ||
      data.error.message ||
      'Odoo RPC hatası';
    throw new Error(`Odoo RPC Hatası: ${sanitizeErrorMessage(odooMsg)}`);
  }

  return data ? data.result : null;
}

/**
 * 3. authenticate(forceRefresh = false)
 * common.authenticate ile UID alır ve gereksiz tekrarları önlemek için kısa süreli bellekte tutar.
 */
async function authenticate(forceRefresh = false) {
  if (!isOdooConfigured()) {
    throw new Error('Odoo entegrasyonu yapılandırılmamış (eksik ortam değişkeni).');
  }

  const { url, db, user, apiKey } = getOdooConfig();
  const cacheKey = `${url}|${db}|${user}`;
  const now = Date.now();

  if (!forceRefresh && uidCache.uid && uidCache.cacheKey === cacheKey && uidCache.expiresAt > now) {
    return uidCache.uid;
  }

  const uid = await jsonRpc('common', 'authenticate', [db, user, apiKey, {}]);

  if (!uid || typeof uid !== 'number') {
    uidCache = { uid: null, cacheKey: null, expiresAt: 0 };
    throw new Error('Odoo kimlik doğrulaması reddedildi (DB adı, kullanıcı veya API anahtarı geçersiz).');
  }

  uidCache = {
    uid,
    cacheKey,
    expiresAt: now + UID_CACHE_TTL_MS
  };

  return uid;
}

/**
 * 4. executeKw(model, method, args = [], kwargs = {})
 * Odoo object.execute_kw çalıştırıcısı.
 */
async function executeKw(model, method, args = [], kwargs = {}) {
  const { db, apiKey } = getOdooConfig();
  const uid = await authenticate();

  return jsonRpc('object', 'execute_kw', [
    db,
    uid,
    apiKey,
    model,
    method,
    args,
    kwargs
  ]);
}

/**
 * 5. healthCheck()
 * Odoo bağlantısını canlı olarak test edip { ok, uid, error } döndürür.
 */
async function healthCheck() {
  if (!isOdooConfigured()) {
    return {
      ok: false,
      uid: null,
      error: 'Odoo yapılandırması eksik (ODOO_URL, ODOO_DB, ODOO_USER, ODOO_API_KEY kontrol edilmelidir).'
    };
  }

  try {
    const uid = await authenticate(true);
    return {
      ok: true,
      uid,
      error: null
    };
  } catch (err) {
    return {
      ok: false,
      uid: null,
      error: sanitizeErrorMessage(err)
    };
  }
}

/**
 * 6. ensureOdooPartner({ name, email, phone })
 * E-posta ile res.partner arar; yoksa yeni müşteri kaydı oluşturup ID döner.
 */
async function ensureOdooPartner({ name, email, phone } = {}) {
  const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanName = typeof name === 'string' && name.trim() ? name.trim() : (cleanEmail || 'B2B Müşteri');
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';

  if (cleanEmail) {
    const existingIds = await executeKw(
      'res.partner',
      'search',
      [[['email', '=ilike', cleanEmail]]],
      { limit: 1 }
    );
    if (Array.isArray(existingIds) && existingIds.length > 0) {
      return Number(existingIds[0]);
    }
  } else {
    const existingByName = await executeKw(
      'res.partner',
      'search',
      [[['name', '=', cleanName]]],
      { limit: 1 }
    );
    if (Array.isArray(existingByName) && existingByName.length > 0) {
      return Number(existingByName[0]);
    }
  }

  const partnerVals = {
    name: cleanName
  };
  if (cleanEmail) partnerVals.email = cleanEmail;
  if (cleanPhone) partnerVals.phone = cleanPhone;

  const createdId = await executeKw('res.partner', 'create', [partnerVals]);
  return normalizeCreatedId(createdId);
}

/**
 * 7. ensureOdooProduct({ name, oemCode, price })
 * Ürünü OEM/SKU koduna (default_code) göre product.product içinde arar;
 * yoksa Odoo 18 stoklu ürün formatında (type: 'consu', is_storable: true) oluşturup ID döner.
 */
async function ensureOdooProduct({ name, oemCode, price } = {}) {
  const cleanCode = typeof oemCode === 'string' ? oemCode.trim() : '';
  const cleanName = typeof name === 'string' && name.trim() ? name.trim() : (cleanCode || 'Yedek Parça');
  const parsedPrice = Number(price);
  const safePrice = Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 0;

  if (cleanCode) {
    const existingIds = await executeKw(
      'product.product',
      'search',
      [[['default_code', '=', cleanCode]]],
      { limit: 1 }
    );
    if (Array.isArray(existingIds) && existingIds.length > 0) {
      return Number(existingIds[0]);
    }
  }

  // Odoo 18 Community kuralı: stoklu ürün için type: 'consu' + is_storable: true
  const productVals = {
    name: cleanName,
    type: 'consu',
    is_storable: true,
    list_price: safePrice
  };
  if (cleanCode) {
    productVals.default_code = cleanCode;
  }

  try {
    const createdId = await executeKw('product.product', 'create', [productVals]);
    return normalizeCreatedId(createdId);
  } catch (createErr) {
    // Stok (stock) modülü kurulu değilse is_storable alanı tanımsız olabilir; güvenli geri dönüş
    const msg = createErr && createErr.message ? String(createErr.message) : '';
    if (msg.includes('is_storable')) {
      const fallbackVals = { ...productVals };
      delete fallbackVals.is_storable;
      const createdId = await executeKw('product.product', 'create', [fallbackVals]);
      return normalizeCreatedId(createdId);
    }
    throw createErr;
  }
}

/**
 * 8. createOdooSaleOrder({ orderNumber, customer, items })
 * - Idempotent: Aynı client_order_ref ile kayıtlı sale.order varsa mevcut ID'yi döner.
 * - Cari ve ürün satırlarını eşleştirip Odoo'da sale.order oluşturur ve ID döner.
 */
async function createOdooSaleOrder({ orderNumber, customer = {}, items = [] } = {}) {
  const orderRef = String(orderNumber || '').trim();
  if (!orderRef) {
    throw new Error('Odoo siparişi oluşturmak için orderNumber gereklidir.');
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Odoo siparişi oluşturmak için en az bir sipariş kalemi gereklidir.');
  }

  // Idempotency kontrolü: Aynı client_order_ref ile kayıtlı sipariş varsa tekrar oluşturma
  const existingOrderIds = await executeKw(
    'sale.order',
    'search',
    [[['client_order_ref', '=', orderRef]]],
    { limit: 1 }
  );
  if (Array.isArray(existingOrderIds) && existingOrderIds.length > 0) {
    return Number(existingOrderIds[0]);
  }

  // Cari (res.partner) eşleştirme
  let partnerId = customer.odooPartnerId ? Number(customer.odooPartnerId) : null;
  if (!partnerId || !Number.isInteger(partnerId) || partnerId <= 0) {
    partnerId = await ensureOdooPartner({
      name: customer.name,
      email: customer.email,
      phone: customer.phone
    });
  }

  // Sipariş kalemleri (product.product) eşleştirme
  const orderLines = [];
  for (const item of items) {
    let productId = item.odooProductId ? Number(item.odooProductId) : null;
    if (!productId || !Number.isInteger(productId) || productId <= 0) {
      productId = await ensureOdooProduct({
        name: item.name,
        oemCode: item.oemCode,
        price: item.price
      });
    }

    const qty = Number(item.quantity);
    const safeQty = Number.isFinite(qty) && qty > 0 ? qty : 1;
    const unitPrice = Number(item.price);
    const safePrice = Number.isFinite(unitPrice) && unitPrice >= 0 ? unitPrice : 0;

    orderLines.push([
      0,
      0,
      {
        product_id: productId,
        name: item.name || item.oemCode || 'Yedek Parça',
        product_uom_qty: safeQty,
        price_unit: safePrice
      }
    ]);
  }

  const saleOrderVals = {
    partner_id: partnerId,
    client_order_ref: orderRef,
    order_line: orderLines
  };

  const createdOrderId = await executeKw('sale.order', 'create', [saleOrderVals]);
  return normalizeCreatedId(createdOrderId);
}

/**
 * 9. fetchOdooStocks()
 * default_code alanı dolu olan product.product kayıtlarının stok ve fiyat bilgilerini çeker.
 */
async function fetchOdooStocks() {
  const records = await executeKw(
    'product.product',
    'search_read',
    [[['default_code', '!=', false], ['default_code', '!=', '']]],
    {
      fields: ['id', 'default_code', 'qty_available', 'list_price']
    }
  );

  if (!Array.isArray(records)) {
    return [];
  }

  return records
    .filter(r => r && typeof r.default_code === 'string' && r.default_code.trim().length > 0)
    .map(r => ({
      id: Number(r.id),
      default_code: r.default_code.trim(),
      qty_available: Number(r.qty_available) || 0,
      list_price: Number(r.list_price) || 0
    }));
}

/**
 * Yardımcı: Prisma Order kaydını tam ilişkileriyle Odoo'ya senkronize eder ve
 * Order (odooOrderId, odooSyncStatus, odooSyncError), CustomerProfile (odooPartnerId)
 * ve Product (odooProductId) alanlarını güvenli şekilde günceller.
 * Asla dışarıya yakalanmamış hata fırlatmaz (Fail-Safe).
 */
async function syncPrismaOrderToOdoo(prisma, orderId, fallbackCustomerEmail = null, prefetchedOrder = null) {
  if (!isOdooConfigured()) {
    const missing = getMissingOdooEnvVars();
    console.warn(`⚠️ [ODOO_SYNC_SKIPPED] Sipariş (${orderId}) aktarılmadı. Eksik ortam değişkenleri: ${missing.join(', ')}`);
    return {
      synced: false,
      skipped: true,
      odooOrderId: null,
      odooSyncStatus: null,
      error: `Odoo yapılandırılmamış (eksik: ${missing.join(', ')}).`
    };
  }

  try {
    let order = null;
    try {
      order = await prisma.order.findUnique({
        where: { id: orderId },
        include: {
          customer: {
            include: {
              user: {
                select: { id: true, email: true, name: true }
              }
            }
          },
          musteri: {
            select: { id: true, email: true, name: true }
          },
          items: {
            include: {
              tenantProduct: {
                include: {
                  product: true
                }
              }
            }
          }
        }
      });
    } catch (prismaQueryErr) {
      console.warn(`⚠️ [ODOO_ORDER_QUERY_FALLBACK] Tam Prisma sorgusu başarısız (${sanitizeErrorMessage(prismaQueryErr)}), bellek içi sipariş verisiyle devam ediliyor.`);
      order = prefetchedOrder || null;
      if (!order) {
        order = await prisma.order.findUnique({
          where: { id: orderId },
          include: {
            customer: true,
            items: {
              include: {
                tenantProduct: {
                  include: {
                    product: true
                  }
                }
              }
            }
          }
        });
      }
    }

    if (!order && prefetchedOrder) {
      order = prefetchedOrder;
    }

    if (!order) {
      return {
        synced: false,
        skipped: false,
        odooOrderId: null,
        odooSyncStatus: 'FAILED',
        error: 'Sipariş bulunamadı.'
      };
    }

    const customerProfile = order.customer || null;
    const customerEmail =
      (customerProfile && customerProfile.user && customerProfile.user.email) ||
      (order.musteri && order.musteri.email) ||
      fallbackCustomerEmail ||
      '';
    const customerName =
      (customerProfile && customerProfile.companyName) ||
      (customerProfile && customerProfile.user && customerProfile.user.name) ||
      (order.musteri && order.musteri.name) ||
      customerEmail ||
      'B2B Müşteri';
    const customerPhone = (customerProfile && customerProfile.phone) || '';

    // 1. Cari (Partner) ID'sini garantile ve CustomerProfile üzerinde sakla
    let partnerId = customerProfile && customerProfile.odooPartnerId ? Number(customerProfile.odooPartnerId) : null;
    if (!partnerId) {
      partnerId = await ensureOdooPartner({
        name: customerName,
        email: customerEmail,
        phone: customerPhone
      });
      if (customerProfile && customerProfile.id && partnerId) {
        await prisma.customerProfile.update({
          where: { id: customerProfile.id },
          data: { odooPartnerId: partnerId }
        }).catch(err => console.warn('[ODOO_PARTNER_SAVE_WARN]:', sanitizeErrorMessage(err)));
      }
    }

    // 2. Ürün ID'lerini garantile ve Product üzerinde sakla
    const odooItems = [];
    for (const item of order.items || []) {
      const prod = item.tenantProduct && item.tenantProduct.product;
      if (!prod) continue;

      let odooProductId = prod.odooProductId ? Number(prod.odooProductId) : null;
      if (!odooProductId) {
        odooProductId = await ensureOdooProduct({
          name: prod.name,
          oemCode: prod.oeNumber,
          price: item.unitPrice || prod.defaultPrice
        });
        if (prod.id && odooProductId) {
          await prisma.product.update({
            where: { id: prod.id },
            data: { odooProductId }
          }).catch(err => console.warn('[ODOO_PRODUCT_SAVE_WARN]:', sanitizeErrorMessage(err)));
        }
      }

      odooItems.push({
        name: prod.name,
        oemCode: prod.oeNumber,
        price: item.unitPrice,
        quantity: item.quantity,
        odooProductId
      });
    }

    if (odooItems.length === 0) {
      throw new Error('Siparişte Odoo ile eşleştirilebilecek ürün kalemi bulunamadı.');
    }

    // 3. Idempotent sale.order oluştur
    const odooOrderId = await createOdooSaleOrder({
      orderNumber: order.orderNumber || order.id,
      customer: {
        name: customerName,
        email: customerEmail,
        phone: customerPhone,
        odooPartnerId: partnerId
      },
      items: odooItems
    });

    // 4. Prisma Order kaydını SYNCED olarak güncelle
    await prisma.order.update({
      where: { id: order.id },
      data: {
        odooOrderId: Number(odooOrderId),
        odooSyncStatus: 'SYNCED',
        odooSyncError: null
      }
    }).catch(err => console.warn('[ODOO_ORDER_UPDATE_WARN]:', sanitizeErrorMessage(err)));

    console.log(`✅ [ODOO_SYNC] Sipariş #${order.orderNumber} Odoo'ya aktarıldı (odooOrderId=${odooOrderId}).`);

    return {
      synced: true,
      skipped: false,
      odooOrderId: Number(odooOrderId),
      odooSyncStatus: 'SYNCED',
      error: null
    };
  } catch (err) {
    const safeMsg = sanitizeErrorMessage(err);
    console.error(`❌ [ODOO_SYNC_ERROR] Sipariş (${orderId}) Odoo aktarımı başarısız:`, safeMsg);

    await prisma.order.update({
      where: { id: orderId },
      data: {
        odooSyncStatus: 'FAILED',
        odooSyncError: safeMsg
      }
    }).catch(updateErr => console.warn('[ODOO_ORDER_FAIL_UPDATE_WARN]:', sanitizeErrorMessage(updateErr)));

    return {
      synced: false,
      skipped: false,
      odooOrderId: null,
      odooSyncStatus: 'FAILED',
      error: safeMsg
    };
  }
}

module.exports = {
  isOdooConfigured,
  getMissingOdooEnvVars,
  jsonRpc,
  authenticate,
  executeKw,
  healthCheck,
  ensureOdooPartner,
  ensureOdooProduct,
  createOdooSaleOrder,
  fetchOdooStocks,
  syncPrismaOrderToOdoo,
  sanitizeErrorMessage
};

