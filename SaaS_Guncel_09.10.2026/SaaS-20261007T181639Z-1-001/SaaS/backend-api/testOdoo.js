const path = require('path');

// Hem `node --env-file=.env testOdoo.js` hem de doğrudan `node testOdoo.js` ile sorunsuz çalışması için
try {
  require('dotenv').config({ path: path.resolve(__dirname, '.env') });
} catch (_) {
  // dotenv kurulu değilse `--env-file=.env` üzerinden gelen değişkenler kullanılır
}

const cleanEnv = (val) => (typeof val === 'string' ? val.trim().replace(/^["']|["']$/g, '') : '');

const ODOO_URL = cleanEnv(process.env.ODOO_URL);
const ODOO_DB = cleanEnv(process.env.ODOO_DB);
const ODOO_USER = cleanEnv(process.env.ODOO_USER);
const ODOO_API_KEY = cleanEnv(process.env.ODOO_API_KEY);

async function testOdoo() {
  if (!ODOO_URL || !ODOO_DB || !ODOO_USER || !ODOO_API_KEY) {
    console.error('Eksik .env bilgisi! ODOO_URL, ODOO_DB, ODOO_USER ve ODOO_API_KEY alanlarını kontrol et.');
    process.exitCode = 1;
    return;
  }

  const baseUrl = ODOO_URL.replace(/\/+$/, '');

  try {
    const res = await fetch(`${baseUrl}/jsonrpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'call',
        params: {
          service: 'common',
          method: 'authenticate',
          args: [ODOO_DB, ODOO_USER, ODOO_API_KEY, {}],
        },
        id: 1,
      }),
    });

    const rawText = await res.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (_) {
      console.error(`Odoo geçersiz JSON yanıtı döndü (HTTP ${res.status}):`, rawText.slice(0, 300));
      process.exitCode = 1;
      return;
    }

    if (data.error) {
      console.error('Odoo Hatasi:', data.error.data?.message || data.error.message);
      process.exitCode = 1;
    } else if (!data.result) {
      console.error('Odoo sunucusuna ulasildi ama giris reddedildi (DB adi, e-posta veya API key hatali olabilir).');
      process.exitCode = 1;
    } else {
      console.log('BASARILI! Odoo baglantisi kuruldu. Kullanici UID:', data.result);
    }
  } catch (err) {
    console.error('Baglanti Hatasi:', err.message);
    process.exitCode = 1;
  }
}

testOdoo();

