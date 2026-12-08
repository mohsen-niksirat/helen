# ربات تلگرام مبل هلن — مبل در خانه‌ی شما 🤖🛋️

ربات تلگرام فارسی که مشتری مبل را در خانه‌ی خودش می‌بیند:
پست مبل را از کانال `@moble_helen` فوروارد می‌کند (یا اسم مدل را می‌نویسد)،
عکس اتاقش را می‌فرستد و هوش مصنوعی مبل را با همان شکل و رنگ داخل عکس می‌گذارد.
بعد قیمت، قسط ماهانه و تماس با مشاور را می‌بیند.

**ربات:** [@Helen_moblbot](https://t.me/Helen_moblbot) — «Helen Mobl» — ID: `9110224355`
(توکن وصل و با `getMe` تأیید شده؛ دستورهای `/start` ،`/models` ،`/help` ،`/admin` ،`/cancel`
و توضیحات فارسی در BotFather ست شده‌اند.)

> نمونه‌ی اولیه است — برای تست در ۳ روز ساخته شده. توکن ربات هیچ‌جای این
> کد نیست: پلتفرم tgcloud احراز هویت Bot API را خودش تزریق می‌کند.
> توکن فقط در GitHub Secrets (ورکر رندر) لازم است.

## معماری — چرا هیبرید؟

پلتفرم **tgcloud** (سرورلس بومی تلگرام) یک V8 isolate است: حدود ۱۲۸ مگابایت رم،
سقف اجرای تقریباً ۵ تا ۱۰ ثانیه، و کاملاً واکنشی — فقط با یک آپدیت تلگرام یا
Mini App RPC بیدار می‌شود. نه cron دارد، نه صف، نه تایمر پس‌زمینه.

یک رندر عکس ۳۰ تا ۹۰ ثانیه طول می‌کشد؛ پس **نمی‌تواند** داخل هندلر tgcloud
اجرا شود. معماری دو لایه است:

```
کاربر (تلگرام)
   │  فوروارد پست / اسم مدل / عکس اتاق
   ▼
tgcloud bot (@Helen_moblbot) — واکنشی، سریع
   │  • شناسایی مدل از کش آیدی پست‌ها (۱۵۴۱–۱۶۱۵)
   │  • ساخت ردیف PENDING در SQLite و جواب فوری «در حال ساخت…»
   │  • پنل ادمین: ارائه‌دهنده‌ی هوش مصنوعی + نرخ دلار
   ▼
GitHub Actions — هر ۲ دقیقه (کرون)
   │  1. npx tgcron run listPending → کارهای pending را از دیتابیس می‌خواند
   │  2. worker/render.mjs → دانلود عکس‌ها (getFile) → رندر با ارائه‌دهنده‌ی فعال
   │  3. sendPhoto با قیمت/قسط/دکمه‌ها → markJob در دیتابیس
   ▼
کاربر عکس نهایی را می‌گیرد (معمولاً ۱ تا ۳ دقیقه بعد)
```

## ساختار پروژه (مثل ریپوی مرجع Playlist_podcast_bot)

```
package.json                 @tgcloud/cli ^0.2.0، tgcloud-cron، tgcloud-api
tgcron.json                  تعریف job کرون listPending (هر ۲ دقیقه)
tgcloud/
  schema.js                  users, models, settings, render_jobs, request_logs
  lib/
    db.js                    ADMIN_ID، getOrCreateUser، get/setSetting،
                             providers، jobs، seed (مثل ریپوی مرجع)
    seed_data.js             ۱۰ آلبوم آخر کانال (auto-generated از data/catalog.json)
    catalog.js               جست‌وجوی مدل با آیدی فوروارد / اسم + قیمت و قسط
    providers.js             پیش‌فرض‌ها (Gemini/OpenAI/OpenRouter/کاستوم)،
                             ماسک کلید، تست اتصال، ساختار درخواست رندر
    jobs.js                  ماشین وضعیت job: pending → processing → done|failed
    texts.js / formatters.js / keyboards.js / constants.js
    cron/
      listPending.js         job کرون: claim کردن jobها + برگرداندن provider فعال
      markJob.js             ثبت done/failed برای یک job (با args داینامیک)
  handlers/
    message.js               /start، فوروارد پست، عکس اتاق، ویزارد ادمین
    callback_query.js        انتخاب مدل، پنل ادمین، رندر دوباره، تماس
    inline_query.js          جست‌وجوی مدل به‌صورت اینلاین
worker/
  render.mjs                 ورکر رندر (روی GitHub runner)
  tgcloudRun.mjs             فراخوانی ماژول tgcloud با args داینامیک (management API)
scripts/generate-seed.mjs    ساخت seed_data.js از data/catalog.json
data/catalog.json            خروجی کانال (۱۰ آلبوم، آیدی ۱۵۴۱–۱۶۱۵، ۶۵ آیدی)
.github/workflows/render-worker.yml
tests/                       تست‌های آفلاین node:test (۲۰+ تست)
```

## ادمین: افزودن ارائه‌دهنده‌ی هوش مصنوعی (بدون دیپلوی مجدد)

فقط محسن (ادمین) می‌تواند. `/admin` → «➕ افزودن ارائه‌دهنده»:

1. پیش‌فرض را انتخاب کند (فقط کلید می‌خواهد):
   - **Gemini** — Base پیش‌فرض `https://generativelanguage.googleapis.com/v1beta`،
     مدل پیش‌فرض `gemini-2.5-flash-image`
   - **OpenAI** — Base پیش‌فرض `https://api.openai.com/v1`، مدل `gpt-image-1`
   - **OpenRouter** — Base پیش‌فرض `https://openrouter.ai/api/v1`
   - **کاستوم** — هر سه فیلد (Base URL، مدل، کلید) را خودت می‌دهی
2. Base URL و مدل پیش‌فرض را قبول کند یا عوض کند.
3. کلید API را بفرستد — پیام کلید بلافاصله حذف می‌شود و کلید هیچ‌جا
   (چت، لاگ، خلاصه) کامل نمایش داده نمی‌شود؛ فقط `****` + ۴ کاراکتر آخر.
4. «تست و ذخیره» — اول یک تست سبک اتصال (لیست مدل‌ها) می‌زند، بعد
   ذخیره و فعال می‌کند. اگر تست ناموفق بود می‌توانی با همان تنظیمات
   ذخیره‌اش کنی یا لغو کنی.

سایر امکانات `/admin`: تنظیم نرخ دلار (تومان برای هر ۱ دلار — قیمت‌ها
و قسط از همان یک عدد حساب می‌شوند)، لیست ارائه‌دهنده‌ها و فعال‌کردن
یکی از آن‌ها، دیدن ۱۰ درخواست اخیر (مدل، زمان، موفق/ناموفق).

تنظیمات در جدول `settings` دیتابیس خود tgcloud ذخیره می‌شوند؛ هیچ
env var و هیچ secrets storeای در پروداکشن وجود ندارد.

## دیپلوی

```bash
npm install
npm test                          # تست‌های آفلاین
npx tgcloud login                 # توکن CLI از @BotFather > bot > Serverless > CLI Access
npm run migrate                   # tgcloud migrate — ساخت جدول‌ها
npm run deploy                    # tgcloud push
npm run status                    # tgcloud status
```

> ⚠️ **TGCLOUD_TOKEN هنوز در دسترس نیست** — مرحله‌ی `login` بدون آن
> انجام نمی‌شود. این توکن با توکن Bot API فرق دارد و فقط برای CLI لازم است.

### GitHub Secrets (برای ورکر رندر)

| Secret | از کجا | کاربرد |
|---|---|---|
| `TGCLOUD_TOKEN` | @BotFather > bot > Serverless > CLI Access | `tgcron run listPending` + فراخوانی markJob |
| `BOT_TOKEN` | @BotFather (توکن @Helen_moblbot) | `getFile` / `sendPhoto` در ورکر — فقط همین‌جا |

بعد از push کردن ریپو، ورک‌فلو `Render worker` هر ۲ دقیقه اجرا می‌شود.
برای تست دستی: تب Actions → Render worker → Run workflow.

### یک نکته‌ی فنی مهم (ثبت‌شده، نه پنهان)

`npx tgcron run <job>` فقط `args` **استاتیک** `tgcron.json` را می‌فرستد؛
فلگی برای args داینامیک ندارد. پس ورکر برای ثبت نتیجه، ماژول `markJob`
را مستقیماً از طریق management API صدا می‌زند (`worker/tgcloudRun.mjs`
با پکیج `tgcloud-api`): یک ماژول entry موقت می‌سازد که فقط در همان یک
فراخوانی `/run` وجود دارد و `markJob` را با `{ jobId, status }` صدا می‌زند.
این API رسمی مستند نیست و از روی CLI بازسازی شده؛ اگر عوض شود،
`tgcloud-cron` هم باید به‌روز شود. اگر ثبت نتیجه ناموفق شود، job در
وضعیت `processing` می‌ماند و بعد از ۱۰ دقیقه به‌عنوان stale دوباره به
صف برمی‌گردد (خودترمیم؛ حداکثر یک تحویل تکراری).

## تست محلی

```bash
npm test                          # 22 تست آفلاین: کاتالوگ، ارائه‌دهنده،
                                  # jobها، ادمین، ورکر، tgcloudRun
npx tgcron check                  # اعتبارسنجی tgcron.json (آفلاین)
npx tgcloud run handlers/message '<json5 payload>' --ctx '{ update: { update_id: 1 } }'
npx tgcron run listPending --local   # اجرای job با فایل‌های محلی
```

تست‌ها به `sdk` نیاز ندارند: منطق خالص در `lib/` است و `db.js` فقط یک
آداپتور نازک روی آن است.

## محدودیت‌های صادقانه

- **تأخیر رندر ۱ تا ۳ دقیقه** است (کرون ۲ دقیقه‌ای + زمان رندر)، نه آنی.
- گیت‌هاب ورک‌فلوهای زمان‌بندی‌شده را در ریپوی بدون فعالیت ۶۰ روزه
  غیرفعال می‌کند؛ اگر ورکر ناگهان ساکت شد، اول Actions را چک کن.
- خروجی `tgcron run` ممکن است لاگ هم داشته باشد؛ ورکر JSON را از دل
  خروجی استخراج می‌کند (`extractJsonObject`).
- عکس‌های مدل در خروجی کانال نیست؛ مرجع رندر همان عکس‌هایی است که
  مشتری با فوروارد پست می‌فرستد (حداکثر ۳ عکس).
- قیمت‌ها از کپشن‌های کانال‌اند (میلیون تومان)؛ تبدیل دلاری فقط وقتی
  نرخ در `/admin` ست شود نمایش داده می‌شود.

## چیزهایی که هنوز لازم است

- [ ] `TGCLOUD_TOKEN` برای `npx tgcloud login` (توکن CLI، جدا از توکن ربات)
- [ ] `BOT_TOKEN` و `TGCLOUD_TOKEN` به‌عنوان GitHub Secrets
- [ ] کلید ارائه‌دهنده‌ی تصویری (از `/admin`، بعد از دیپلوی)
- [ ] `tgcloud push` + `tgcloud migrate` (بعد از login)
- [ ] تست سرتاسری با یک مدل واقعی (فوروارد پست ژینو → عکس اتاق → رندر)
