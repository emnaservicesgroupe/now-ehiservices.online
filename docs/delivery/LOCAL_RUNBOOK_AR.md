# دليل التشغيل المحلي — Globe Bridge (نسخة تجربة على جهازك فقط)

هذه النسخة تعمل **على جهازك فقط** ولا تتصل بأي خادم أو نطاق. كل كلمات المرور والمفاتيح تُولَّد محليًا وتُحفظ في مجلد `.local-only/` المستثنى من Git.

## ما تحتاجه مرة واحدة
- Node 22 أو أحدث، و`pnpm` (`corepack enable`).
- PostgreSQL 16 أو أحدث (على macOS: `brew install postgresql@16`).

## التشغيل (أربعة أوامر)
```bash
pnpm install
pnpm build:apps
pnpm local:db        # يشغّل PostgreSQL خاصًا على 127.0.0.1:54329 (بياناته في .local-only/pgdata)
pnpm local:setup     # ينشئ قاعدة gb_local ويطبّق الهجرات وينشئ حساب Super Admin
pnpm local:demo      # (اختياري) بيانات تجريبية اصطناعية: موظفان و3 مرشحين وهميين
pnpm local:start     # يشغّل الـAPI والـCRM والموقع
```
بعد التشغيل:
- **CRM:** http://localhost:3000
- **الموقع:** http://localhost:3001 (عربي `/ar`، إنجليزي `/en`)
- **API:** http://127.0.0.1:4000

## حساب Super Admin
- التفاصيل في `.local-only/OWNER_LOGIN.txt` (بريد `owner@globebridge.local` وكلمة مرور قوية عشوائية).
- أول دخول: النظام **يفرض التحقق بخطوتين**. امسح رمز QR بتطبيق مصادقة (Google Authenticator أو 1Password أو Authy).
- لتغيير كلمة المرور بعد الدخول: من إعدادات الحساب داخل CRM.
- حسابات الموظفين التجريبية في `.local-only/DEMO_STAFF_LOGIN.txt` (بلا تحقق بخطوتين، للتجربة فقط).

## الإيقاف والحالة
```bash
pnpm local:status    # أي خدمة تعمل
pnpm local:stop      # يوقف API وCRM والموقع
pnpm local:db-stop   # يوقف PostgreSQL المحلي
```

## مسح بيانات الاختبار فقط
```bash
pnpm local:reset --yes   # يحذف قاعدة gb_local المحلية وملفات الدخول فقط، ثم نفّذ local:setup من جديد
```
لا يستطيع هذا الأمر حذف أي قاعدة أخرى، ويرفض العمل إن لم يكن عنوان القاعدة هذا الجهاز نفسه.

## ضمانات مدمجة في السكربت
- يرفض أي قاعدة بيانات ليست على `127.0.0.1` أو `localhost`.
- يرفض العمل بوضع الإنتاج.
- لا يتصل بأي خادم بعيد، ولا يستخدم SSH أو نشر أو DNS.
- لا يرسل بريدًا ولا واتساب: لا يوجد مرسل مفعّل أصلًا. زر واتساب في الموقع مجرد رابط محادثة.
- لا يوجد فحص فيروسات حقيقي محليًا ما لم تشغّل ClamAV بنفسك وتضبط `CLAMD_HOST`؛ والواجهة تقول ذلك صراحة.

## إن لم يعمل شيء
- السجلات في `.local-only/logs/` (`api.log` و`crm.log` و`web.log` و`postgres.log`).
- المنفذ مشغول؟ أوقف الخدمات بـ`pnpm local:stop` أو أغلق ما يستخدم 3000/3001/4000/54329.
- «PostgreSQL was not found»: ثبّته أولًا، أو وجّه `LOCAL_ADMIN_URL` إلى PostgreSQL محلي لديك (مستخدم superuser).
