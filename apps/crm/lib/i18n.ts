export type Locale = "en" | "ar";
export const LOCALES: readonly Locale[] = ["en", "ar"];
export const dirOf = (l: Locale) => (l === "ar" ? "rtl" : "ltr");

const en = {
  appName: "Globe Bridge CRM",
  common: { loading: "Loading…", retry: "Try again", save: "Save changes", cancel: "Cancel", search: "Search", back: "Back", all: "All", male: "Male", female: "Female", unknown: "Unknown", signOut: "Sign out", language: "العربية", menu: "Menu", close: "Close", none: "—", requiredHint: "Required", loadMore: "Load more", showing: "Showing {n} of {total}" },
  errors: {
    generic: "Something went wrong. Please try again.",
    network: "Cannot reach the server. Check your connection and try again.",
    "auth.invalid_credentials": "Email or password is incorrect.",
    "auth.invalid_code": "That verification code is incorrect or was already used.",
    "auth.mfa_required": "Enter the 6-digit code from your authenticator app.",
    "auth.forbidden": "You do not have permission to do this.",
    "auth.mfa_enrollment_required": "Set up two-factor authentication to continue.",
    "conflict.version": "Someone else changed this record while you were editing. Reload to see the latest version, then apply your change again.",
    "rate_limited": "Too many attempts. Please wait a minute and try again.",
    "not_found": "This record does not exist or you do not have access to it.",
    "validation.failed": "Please check the highlighted fields.",
    "conflict.duplicate": "A record with these details already exists.",
  } as Record<string, string>,
  login: { title: "Sign in", subtitle: "Staff access to the Globe Bridge platform", email: "Email", password: "Password", code: "Verification code", codeHint: "6 digits from your authenticator app", submit: "Sign in", restricted: "Authorised staff only. Activity is logged." },
  mfa: { title: "Set up two-factor authentication", intro: "Your role requires a second factor. Scan the QR code with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password…), then enter the 6-digit code to confirm.", start: "Start setup", secret: "Can't scan? Enter this key manually", code: "6-digit code", confirm: "Confirm and continue", done: "Two-factor authentication is on." },
  nav: { dashboard: "Dashboard", candidates: "Candidates", employers: "Employers", inquiries: "Website inquiries", groupPartners: "Partners", groupOverview: "Overview", groupRecruitment: "Recruitment", security: "Two-factor security" },
  dash: { title: "Dashboard", subtitle: "Live figures from the database, limited to the records you are allowed to see.", total: "Candidates", male: "Male", female: "Female", unitHint: "Unique people (applications are counted separately once they exist)", filter: "Filter: {f}", recent: "Recently added", none: "No candidates yet", noneBody: "Add the first candidate to see figures here.", add: "Add candidate", tz: "Times shown in Europe/Tirane" },
  inq: {
    title: "Website inquiries", subtitle: "Messages sent through the public website contact form. Each one records the privacy notice the visitor accepted.",
    status: "Status", all: "All statuses", received: "Received", consent: "Consent", unverified: "Email not verified", country: "Country", wa: "WhatsApp", noMessage: "No message", call: "Call",
    statuses: { new: "New", contacted: "Contacted", closed: "Closed" } as Record<string, string>,
    interests: { albania_inside: "Albania (inside)", albania_abroad: "Albania (from abroad)", romania: "Romania", canada_job_search: "Canada job search", tourist_visa: "European tourist visa", employer: "Employer", agency: "Agency", other: "Other" } as Record<string, string>,
    emptyTitle: "No inquiries yet", emptyBody: "Messages from the website contact form will appear here.", noResults: "No inquiries with this status",
  },
  cand: {
    title: "Candidates", add: "Add candidate", fileNo: "File no.", name: "Name", sex: "Sex", created: "Added", version: "Version",
    searchPh: "Search name or file number", noResults: "No candidates match", noResultsBody: "Try a different search or clear the filters.",
    emptyTitle: "No candidates yet", emptyBody: "Candidates you create or are assigned will appear here.", scopeNote: "You only see candidates you are authorised to access.",
    newTitle: "New candidate", givenNames: "Given names (as in passport)", familyName: "Family name (as in passport)", entity: "Legal entity", create: "Create candidate", created_ok: "Candidate {no} created.",
    detail: "Candidate", edit: "Edit details", saved: "Changes saved.", reload: "Reload latest", refNote: "Reference data from the database. Passport, documents, applications and finance arrive in later releases.",
  },
  emp: {
    title: "Employers", subtitle: "Companies that hire through us. You only see employers you are authorised to access.", add: "Add employer",
    name: "Company name", country: "Country", city: "City", industry: "Industry", website: "Website", registrationNo: "Registration no.", notes: "Internal notes",
    status: "Status", contacts: "Contacts", created: "Added", version: "Version", entity: "Legal entity",
    statuses: { prospect: "Prospect", active: "Active", inactive: "Inactive" } as Record<string, string>,
    allStatuses: "All statuses", allCountries: "All countries", searchPh: "Search company, city or industry",
    emptyTitle: "No employers yet", emptyBody: "Employers you add or are assigned will appear here.", noResults: "No employers match", noResultsBody: "Try a different search or clear the filters.",
    newTitle: "New employer", create: "Create employer", created_ok: "Employer created.", saved: "Changes saved.", reload: "Reload latest",
    duplicateHint: "An employer with this name already exists in this country.",
    archive: "Archive employer", archiveConfirm: "Archive this employer? It will disappear from lists; its history is kept.", archived: "This employer is archived.",
    contactsTitle: "Contact people", addContact: "Add contact", fullName: "Full name", roleTitle: "Role", email: "Email", phone: "Phone",
    primary: "Primary contact", makePrimary: "Make primary", remove: "Remove", removeConfirm: "Remove this contact?", unverified: "Not verified",
    noContacts: "No contacts yet", noContactsBody: "Add at least one person we can reach at this company.", reachHint: "Email or phone is required.",
    contactAdded: "Contact added.", contactSaved: "Contact updated.", contactRemoved: "Contact removed.", details: "Company details",
  },
};

type Dict = typeof en;
const ar: Dict = {
  appName: "نظام غلوب بريدج",
  common: { loading: "جارٍ التحميل…", retry: "إعادة المحاولة", save: "حفظ التغييرات", cancel: "إلغاء", search: "بحث", back: "رجوع", all: "الكل", male: "ذكور", female: "إناث", unknown: "غير محدد", signOut: "تسجيل الخروج", language: "English", menu: "القائمة", close: "إغلاق", none: "—", requiredHint: "مطلوب", loadMore: "عرض المزيد", showing: "عرض {n} من {total}" },
  errors: {
    generic: "حدث خطأ ما. يرجى المحاولة مرة أخرى.",
    network: "تعذّر الاتصال بالخادم. تحقق من الاتصال وحاول مجددًا.",
    "auth.invalid_credentials": "البريد الإلكتروني أو كلمة المرور غير صحيحة.",
    "auth.invalid_code": "رمز التحقق غير صحيح أو سبق استخدامه.",
    "auth.mfa_required": "أدخل الرمز المكوّن من 6 أرقام من تطبيق المصادقة.",
    "auth.forbidden": "ليست لديك صلاحية لتنفيذ هذا الإجراء.",
    "auth.mfa_enrollment_required": "فعّل التحقق بخطوتين للمتابعة.",
    "conflict.version": "قام مستخدم آخر بتعديل هذا السجل أثناء تعديلك. أعد التحميل لرؤية أحدث نسخة ثم طبّق تعديلك مرة أخرى.",
    "rate_limited": "محاولات كثيرة. انتظر دقيقة ثم حاول مجددًا.",
    "not_found": "هذا السجل غير موجود أو لا تملك صلاحية الوصول إليه.",
    "validation.failed": "يرجى مراجعة الحقول المحددة.",
    "conflict.duplicate": "يوجد سجل بهذه البيانات مسبقًا.",
  },
  login: { title: "تسجيل الدخول", subtitle: "دخول الموظفين إلى منصة غلوب بريدج", email: "البريد الإلكتروني", password: "كلمة المرور", code: "رمز التحقق", codeHint: "6 أرقام من تطبيق المصادقة", submit: "دخول", restricted: "للموظفين المصرّح لهم فقط. يتم تسجيل كل النشاط." },
  mfa: { title: "تفعيل التحقق بخطوتين", intro: "يتطلب دورك عاملًا ثانيًا للتحقق. امسح رمز QR بتطبيق مصادقة (Google Authenticator أو Microsoft Authenticator أو 1Password…) ثم أدخل الرمز المكوّن من 6 أرقام للتأكيد.", start: "بدء الإعداد", secret: "تعذّر المسح؟ أدخل هذا المفتاح يدويًا", code: "رمز من 6 أرقام", confirm: "تأكيد والمتابعة", done: "تم تفعيل التحقق بخطوتين." },
  nav: { dashboard: "لوحة التحكم", candidates: "المترشحون", employers: "الشركات المشغّلة", inquiries: "طلبات الموقع", groupPartners: "الشركاء", groupOverview: "نظرة عامة", groupRecruitment: "التوظيف", security: "الأمان والتحقق بخطوتين" },
  dash: { title: "لوحة التحكم", subtitle: "أرقام حيّة من قاعدة البيانات، مقتصرة على السجلات المسموح لك برؤيتها.", total: "المترشحون", male: "ذكور", female: "إناث", unitHint: "أشخاص فريدون (تُحسب الطلبات بشكل منفصل عند إضافتها)", filter: "التصفية: {f}", recent: "أُضيفوا مؤخرًا", none: "لا يوجد مترشحون بعد", noneBody: "أضف أول مترشح لتظهر الأرقام هنا.", add: "إضافة مترشح", tz: "التوقيت المعروض: أوروبا/تيرانا" },
  inq: {
    title: "طلبات الموقع", subtitle: "رسائل أُرسلت عبر نموذج التواصل في الموقع العام. يسجّل كل طلب إشعار الخصوصية الذي وافق عليه الزائر.",
    status: "الحالة", all: "كل الحالات", received: "وقت الاستلام", consent: "الموافقة", unverified: "البريد غير موثّق", country: "البلد", wa: "واتساب", noMessage: "بلا رسالة", call: "اتصال",
    statuses: { new: "جديد", contacted: "تم التواصل", closed: "مغلق" },
    interests: { albania_inside: "ألبانيا (من الداخل)", albania_abroad: "ألبانيا (من الخارج)", romania: "رومانيا", canada_job_search: "البحث عن عمل في كندا", tourist_visa: "تأشيرة سياحة أوروبية", employer: "شركة", agency: "وكالة", other: "أخرى" },
    emptyTitle: "لا توجد طلبات بعد", emptyBody: "ستظهر هنا رسائل نموذج التواصل في الموقع.", noResults: "لا توجد طلبات بهذه الحالة",
  },
  cand: {
    title: "المترشحون", add: "إضافة مترشح", fileNo: "رقم الملف", name: "الاسم", sex: "الجنس", created: "تاريخ الإضافة", version: "الإصدار",
    searchPh: "ابحث بالاسم أو رقم الملف", noResults: "لا توجد نتائج مطابقة", noResultsBody: "جرّب بحثًا مختلفًا أو أزل عوامل التصفية.",
    emptyTitle: "لا يوجد مترشحون بعد", emptyBody: "سيظهر هنا المترشحون الذين تُنشئهم أو تُسند إليك.", scopeNote: "ترى فقط المترشحين المصرّح لك بالوصول إليهم.",
    newTitle: "مترشح جديد", givenNames: "الاسم الأول (كما في جواز السفر)", familyName: "اللقب (كما في جواز السفر)", entity: "الكيان القانوني", create: "إنشاء المترشح", created_ok: "تم إنشاء المترشح {no}.",
    detail: "المترشح", edit: "تعديل البيانات", saved: "تم حفظ التغييرات.", reload: "إعادة تحميل الأحدث", refNote: "بيانات مرجعية من قاعدة البيانات. تُضاف بيانات الجواز والمستندات والطلبات والمحاسبة في إصدارات لاحقة.",
  },
  emp: {
    title: "الشركات المشغّلة", subtitle: "الشركات التي توظّف عن طريقنا. ترى فقط الشركات المصرّح لك بالوصول إليها.", add: "إضافة شركة",
    name: "اسم الشركة", country: "البلد", city: "المدينة", industry: "القطاع", website: "الموقع الإلكتروني", registrationNo: "رقم السجل التجاري", notes: "ملاحظات داخلية",
    status: "الحالة", contacts: "جهات الاتصال", created: "تاريخ الإضافة", version: "الإصدار", entity: "الكيان القانوني",
    statuses: { prospect: "محتملة", active: "نشطة", inactive: "غير نشطة" },
    allStatuses: "كل الحالات", allCountries: "كل البلدان", searchPh: "ابحث باسم الشركة أو المدينة أو القطاع",
    emptyTitle: "لا توجد شركات بعد", emptyBody: "ستظهر هنا الشركات التي تضيفها أو تُسند إليك.", noResults: "لا توجد شركات مطابقة", noResultsBody: "جرّب بحثًا مختلفًا أو أزل عوامل التصفية.",
    newTitle: "شركة جديدة", create: "إنشاء الشركة", created_ok: "تم إنشاء الشركة.", saved: "تم حفظ التغييرات.", reload: "إعادة تحميل الأحدث",
    duplicateHint: "توجد شركة بهذا الاسم في هذا البلد مسبقًا.",
    archive: "أرشفة الشركة", archiveConfirm: "أرشفة هذه الشركة؟ ستختفي من القوائم مع الاحتفاظ بسجلها.", archived: "هذه الشركة مؤرشفة.",
    contactsTitle: "الأشخاص المسؤولون", addContact: "إضافة جهة اتصال", fullName: "الاسم الكامل", roleTitle: "المنصب", email: "البريد الإلكتروني", phone: "الهاتف",
    primary: "جهة الاتصال الرئيسية", makePrimary: "تعيين كرئيسية", remove: "إزالة", removeConfirm: "إزالة جهة الاتصال هذه؟", unverified: "غير موثّقة",
    noContacts: "لا توجد جهات اتصال بعد", noContactsBody: "أضف شخصًا واحدًا على الأقل يمكن التواصل معه في هذه الشركة.", reachHint: "البريد الإلكتروني أو الهاتف مطلوب.",
    contactAdded: "تمت إضافة جهة الاتصال.", contactSaved: "تم تحديث جهة الاتصال.", contactRemoved: "تمت إزالة جهة الاتصال.", details: "بيانات الشركة",
  },
};

export const DICTS: Record<Locale, Dict> = { en, ar };
export type { Dict };

export const fmt = (s: string, vars: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));
