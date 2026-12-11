export type Locale = "en" | "ar";
export const LOCALES: readonly Locale[] = ["en", "ar"];
export const isLocale = (v: string): v is Locale => (LOCALES as readonly string[]).includes(v);
export const dirOf = (l: Locale) => (l === "ar" ? "rtl" : "ltr");

export const INTERESTS = ["albania_inside", "albania_abroad", "romania", "canada_job_search", "tourist_visa", "employer", "agency", "other"] as const;
export type Interest = (typeof INTERESTS)[number];

type Service = { id: Interest; title: string; body: string };

const en = {
  brand: "Globe Bridge Solutions",
  tagline: "International recruitment & visa support",
  nav: { home: "Home", jobs: "Jobs", services: "Services", employers: "For employers", agencies: "For agencies", about: "About", contact: "Contact", cta: "Get in touch", menu: "Menu", close: "Close", primary: "Primary", language: "العربية" },
  meta: { homeTitle: "Globe Bridge Solutions — International recruitment & visa support", homeDesc: "Recruitment and visa support for workers and employers: Albania, Romania, Canada job search and European tourist visas.", servicesTitle: "Services", employersTitle: "For employers", agenciesTitle: "For recruitment agencies", aboutTitle: "About us", contactTitle: "Contact us", privacyTitle: "Privacy notice", jobsTitle: "Open jobs" },
  home: {
    eyebrow: "Recruitment · Visas · Documentation",
    title: "A clear path from application to arrival",
    lead: "We help workers, employers and partner agencies move through international recruitment and visa procedures in an organised, documented way.",
    ctaPrimary: "Tell us what you need", ctaSecondary: "See our services",
    servicesTitle: "What we do", servicesLead: "Each destination follows its own rules. We handle your file according to the procedure that actually applies to you.",
    stepsTitle: "How a file moves", stepsLead: "Every candidate has one file that follows the same clear stages.",
    steps: [
      { t: "Register", b: "Your details and documents are collected once and checked for what is missing." },
      { t: "Review & match", b: "We review your profile and, where relevant, match it to employer requirements." },
      { t: "Employer decision", b: "The employer reviews and decides. We keep you informed of the outcome." },
      { t: "Permits & visa", b: "We prepare and follow the procedure that applies to your destination. Authorities take the decision." },
      { t: "Arrival & follow-up", b: "We keep your file open through travel and the start of work." },
    ],
    noticeTitle: "What we do not promise",
    notice: "We cannot guarantee a job, a visa or a permit. Employers and government authorities make those decisions. We are transparent about each stage, and fees are agreed in writing before a service starts.",
    audienceTitle: "Who we work with",
    audiences: [
      { t: "Job seekers", b: "Workers looking for opportunities in Albania, Romania or Canada, and travellers needing a European visa.", href: "contact?interest=albania_abroad" },
      { t: "Employers", b: "Companies that need workers and want a documented, organised recruitment process.", href: "employers" },
      { t: "Recruitment agencies", b: "Partner agencies that want a reliable channel for their candidates.", href: "agencies" },
    ],
    closingTitle: "Ready to start?", closingBody: "Send us a short message. A member of our team will get back to you.", closingCta: "Contact us",
  },
  services: {
    title: "Our services",
    lead: "Choose the route that matches your situation. If you are unsure, contact us and we will point you to the right one.",
    items: [
      { id: "albania_inside", title: "Work in Albania — already in the country", body: "For people who are already in Albania. We review your residence and work-authorisation situation first, then help with employer selection and the applicable employment steps." },
      { id: "albania_abroad", title: "Work in Albania — from abroad", body: "For people outside Albania. We prepare your documents, present your profile to employers, and follow the contract, permit and visa procedure that applies to your case." },
      { id: "romania", title: "Work in Romania", body: "Employer matching, employment documents and the visa and residence procedure, handled according to the requirements that currently apply to your category." },
      { id: "canada_job_search", title: "Job search in Canada", body: "A job-search service: CV review in English or French, matching to published opportunities, and support with applications. It is not a guarantee of a job offer or a work permit, and any employer-sponsored procedure depends on the employer and the authorities." },
      { id: "tourist_visa", title: "European tourist visa support", body: "Guidance on the document checklist for your destination, appointment preparation and file review. Requirements differ by country and nationality; we confirm them for your case." },
    ] satisfies Service[],
    note: "Procedures and requirements are set by the authorities of each country and change over time. We confirm the current requirements for your case before you pay for or submit anything.",
    cta: "Ask about this service",
  },
  employers: {
    title: "For employers",
    lead: "Recruit workers through a documented, step-by-step process.",
    points: [
      { t: "Profiles first, identity later", b: "We present candidates by reference with their occupation, experience and availability. Identity and contact details are shared only after the candidate's consent and our review." },
      { t: "One clear file per candidate", b: "Documents, interviews, your decision and the permit and visa stages are tracked in a single record, so you always know where each hire stands." },
      { t: "You decide", b: "You choose whom to interview and whom to hire. We organise the process around your decision." },
      { t: "Procedures that fit the destination", b: "Each country has its own permit and visa rules. We follow the one that applies to your hire." },
    ],
    cta: "Discuss your hiring needs",
  },
  agencies: {
    title: "For recruitment agencies",
    lead: "Bring your candidates into a structured process and keep visibility over your own files.",
    points: [
      { t: "Your files stay yours", b: "Each agency works only with its own candidates. Agencies do not see each other's records." },
      { t: "Clear status tracking", b: "Follow each candidate from registration to arrival and see what is missing at every stage." },
      { t: "Agreed terms in writing", b: "Commercial terms are agreed with you in writing before work starts." },
    ],
    cta: "Talk to us about a partnership",
  },
  about: {
    title: "About Globe Bridge Solutions",
    lead: "We connect workers and employers across borders and keep every step of the procedure organised and documented.",
    sections: [
      { t: "What we do", b: "Globe Bridge Solutions supports international recruitment and visa procedures. We prepare documents, coordinate with employers and partner agencies, and follow each file until the candidate has arrived and started work." },
      { t: "How we work", b: "Every candidate has one file with clear stages. Documents are kept with access limited to the people who need them. Statuses are recorded with who changed them and when." },
      { t: "Our limits", b: "We are not a government authority. We cannot issue visas or permits and we cannot guarantee their approval. We guide and organise; authorities and employers decide." },
    ],
  },
  jobs: {
    title: "Open jobs", lead: "Jobs our partner employers have asked us to fill. Each one is checked by our team before it is published.",
    search: "Search", searchLabel: "Job title or city", country: "Country", allCountries: "All countries",
    results: "{n} open jobs", result1: "1 open job", none: "No open jobs match your search right now.",
    noneBody: "Send us your details and we will contact you when a suitable job opens.", noneCta: "Send your details",
    positions: "{n} positions", position1: "1 position", salaryHidden: "Salary shared with shortlisted candidates",
    gross: "gross", net: "net", hours: "{n} hours a week", accommodation: "Accommodation provided", noAccommodation: "No accommodation",
    meals: "Meals provided", noMeals: "No meals", deadline: "Apply by {date}",
    eligibility: { inside: "For candidates living in Albania", outside: "For candidates living outside Albania", both: "Candidates in or outside Albania" } as Record<string, string>,
    view: "View job", apply: "Apply for this job", back: "All jobs", details: "About the job", conditions: "Conditions",
    employerNote: "The employer's name is shared with shortlisted candidates.",
    disclaimer: "Applying does not guarantee a job, a permit or a visa. The employer selects candidates and the authorities decide on permits.",
    prev: "Previous", next: "Next", pageOf: "Page {p} of {n}", unavailable: "The job list cannot be loaded right now. Please try again later.",
    applyMessage: "I would like to apply for: {title} ({place}). Job reference {ref}.",
  },
  contact: {
    title: "Contact us",
    lead: "Tell us what you need and we will get back to you. This form is the fastest way to reach us.",
    directTitle: "Prefer to talk directly?", directLead: "You can also reach us on WhatsApp or by email.", whatsappLabel: "WhatsApp", whatsappCta: "Chat on WhatsApp", emailLabel: "Email",
    interest: "I am interested in", name: "Full name", email: "Email", phone: "Phone / WhatsApp (optional)", country: "Country of residence (optional)", nationality: "Nationality (optional)", message: "Message (optional)",
    consent: "I agree that Globe Bridge Solutions may use these details to contact me about my request, as described in the", consentLink: "privacy notice",
    submit: "Send message", sending: "Sending…", required: "required",
    success: "Thank you. We have received your message and will get back to you.", successNote: "If you do not hear from us, please check that the email address is correct and try again.",
    errors: { generic: "We could not send your message. Please try again in a moment.", network: "Cannot reach the server. Check your connection and try again.", rate: "Too many messages from this connection. Please wait a minute and try again.", validation: "Please check the highlighted fields.", consent: "Please accept the privacy notice to continue." },
    interests: { albania_inside: "Work in Albania (already in Albania)", albania_abroad: "Work in Albania (from abroad)", romania: "Work in Romania", canada_job_search: "Job search in Canada", tourist_visa: "European tourist visa", employer: "Hiring workers (employer)", agency: "Partnership (recruitment agency)", other: "Something else" } as Record<Interest, string>,
  },
  privacy: {
    title: "Privacy notice", updated: "Last updated: {d}",
    sections: [
      { t: "Who we are", b: "Globe Bridge Solutions SHPK (“we”) operates this website." },
      { t: "What we collect", b: "Through the contact form: your name, email address, and — if you choose to give them — phone number, country of residence and message. We also record the time you accepted this notice and the version you accepted." },
      { t: "Why we use it", b: "To reply to your request and to discuss the recruitment or visa service you asked about. We do not sell your data and we do not use it for unrelated marketing." },
      { t: "Who can see it", b: "Authorised members of our team. Access is limited to the people who need it to answer you." },
      { t: "How long we keep it", b: "Only as long as needed to respond to you and for any service you request. You can ask us to delete your contact request at any time." },
      { t: "Your rights", b: "You may ask to see, correct or delete the details you gave us, or withdraw your consent, by contacting us through the contact form and mentioning this request." },
      { t: "Cookies", b: "This website sets no tracking or advertising cookies." },
    ],
  },
  footer: { rights: "© {y} Globe Bridge Solutions SHPK", privacy: "Privacy notice", disclaimer: "We do not guarantee jobs, visas or permits." },
  notFound: { title: "Page not found", body: "The page you are looking for does not exist.", back: "Back to home" },
};

type Dict = typeof en;

const ar: Dict = {
  brand: "غلوب بريدج سوليوشنز",
  tagline: "التوظيف الدولي ودعم التأشيرات",
  nav: { home: "الرئيسية", jobs: "الوظائف", services: "خدماتنا", employers: "للشركات", agencies: "للوكالات", about: "من نحن", contact: "تواصل معنا", cta: "تواصل معنا", menu: "القائمة", close: "إغلاق", primary: "التنقل الرئيسي", language: "English" },
  meta: { homeTitle: "غلوب بريدج سوليوشنز — التوظيف الدولي ودعم التأشيرات", homeDesc: "خدمات التوظيف ودعم التأشيرات للعمال وأصحاب العمل: ألبانيا ورومانيا والبحث عن عمل في كندا وتأشيرات السياحة الأوروبية.", servicesTitle: "خدماتنا", employersTitle: "للشركات وأصحاب العمل", agenciesTitle: "لوكالات التوظيف", aboutTitle: "من نحن", contactTitle: "تواصل معنا", privacyTitle: "إشعار الخصوصية", jobsTitle: "الوظائف المتاحة" },
  home: {
    eyebrow: "التوظيف · التأشيرات · الوثائق",
    title: "طريق واضح من التقديم إلى الوصول",
    lead: "نساعد العمال وأصحاب العمل والوكالات الشريكة على اجتياز إجراءات التوظيف الدولي والتأشيرات بطريقة منظمة وموثّقة.",
    ctaPrimary: "أخبرنا بما تحتاجه", ctaSecondary: "اطّلع على خدماتنا",
    servicesTitle: "ما نقوم به", servicesLead: "لكل وجهة قواعدها الخاصة. نتعامل مع ملفك وفق الإجراء الذي ينطبق عليك فعلًا.",
    stepsTitle: "كيف يتقدّم الملف", stepsLead: "لكل مترشح ملف واحد يمر بنفس المراحل الواضحة.",
    steps: [
      { t: "التسجيل", b: "نجمع بياناتك ووثائقك مرة واحدة ونتحقق مما ينقص." },
      { t: "المراجعة والمطابقة", b: "نراجع ملفك، وعند الاقتضاء نطابقه مع متطلبات الشركات." },
      { t: "قرار صاحب العمل", b: "تراجع الشركة الملف وتتخذ قرارها، ونُبقيك على اطلاع بالنتيجة." },
      { t: "التصاريح والتأشيرة", b: "نُعدّ ونتابع الإجراء المنطبق على وجهتك. والقرار بيد الجهات الرسمية." },
      { t: "الوصول والمتابعة", b: "يبقى ملفك مفتوحًا خلال السفر وبداية العمل." },
    ],
    noticeTitle: "ما لا نعد به",
    notice: "لا يمكننا ضمان الحصول على وظيفة أو تأشيرة أو تصريح؛ فهذه القرارات تعود لأصحاب العمل والجهات الحكومية. نحن شفافون في كل مرحلة، ويُتَّفق على الرسوم كتابيًا قبل بدء أي خدمة.",
    audienceTitle: "مع من نعمل",
    audiences: [
      { t: "الباحثون عن عمل", b: "عمال يبحثون عن فرص في ألبانيا أو رومانيا أو كندا، ومسافرون يحتاجون تأشيرة أوروبية.", href: "contact?interest=albania_abroad" },
      { t: "الشركات", b: "شركات تحتاج إلى عمال وتريد عملية توظيف منظمة وموثّقة.", href: "employers" },
      { t: "وكالات التوظيف", b: "وكالات شريكة تريد قناة موثوقة لمترشحيها.", href: "agencies" },
    ],
    closingTitle: "هل أنت مستعد للبدء؟", closingBody: "أرسل لنا رسالة قصيرة وسيعود إليك أحد أعضاء فريقنا.", closingCta: "تواصل معنا",
  },
  services: {
    title: "خدماتنا",
    lead: "اختر المسار المناسب لوضعك. وإن لم تكن متأكدًا فتواصل معنا لنرشدك إلى المسار الصحيح.",
    items: [
      { id: "albania_inside", title: "العمل في ألبانيا — لمن هو داخل البلاد", body: "لمن يقيم حاليًا في ألبانيا. نراجع أولًا وضع الإقامة وإذن العمل، ثم نساعد في اختيار صاحب العمل وفي خطوات التوظيف المنطبقة." },
      { id: "albania_abroad", title: "العمل في ألبانيا — من الخارج", body: "لمن هو خارج ألبانيا. نجهّز وثائقك ونعرض ملفك على أصحاب العمل ونتابع إجراءات العقد والتصريح والتأشيرة المنطبقة على حالتك." },
      { id: "romania", title: "العمل في رومانيا", body: "مطابقة مع أصحاب العمل ووثائق التوظيف وإجراءات التأشيرة والإقامة، وفق المتطلبات السارية حاليًا على فئتك." },
      { id: "canada_job_search", title: "البحث عن عمل في كندا", body: "خدمة بحث عن عمل: مراجعة السيرة الذاتية بالإنجليزية أو الفرنسية، والمطابقة مع فرص منشورة، والمساعدة في التقديم. وهي ليست ضمانًا لعرض عمل أو تصريح عمل، وأي إجراء بكفالة صاحب العمل يعتمد على الشركة والسلطات." },
      { id: "tourist_visa", title: "دعم تأشيرة السياحة الأوروبية", body: "إرشاد حول قائمة الوثائق لوجهتك، والتحضير للموعد، ومراجعة الملف. تختلف المتطلبات بحسب البلد والجنسية، ونؤكدها لك حسب حالتك." },
    ] satisfies Service[],
    note: "الإجراءات والمتطلبات تحددها سلطات كل دولة وتتغير مع الوقت. نؤكد لك المتطلبات الحالية لحالتك قبل أن تدفع أو تقدّم أي شيء.",
    cta: "اسأل عن هذه الخدمة",
  },
  employers: {
    title: "للشركات وأصحاب العمل",
    lead: "وظّف العمال عبر عملية موثّقة تسير خطوة بخطوة.",
    points: [
      { t: "الملف أولًا والهوية لاحقًا", b: "نعرض المترشحين برقم مرجعي مع مهنتهم وخبرتهم وتوفرهم. ولا تُشارَك بيانات الهوية والاتصال إلا بعد موافقة المترشح ومراجعتنا." },
      { t: "ملف واحد واضح لكل مترشح", b: "تُتابَع الوثائق والمقابلات وقرارك ومراحل التصريح والتأشيرة في سجل واحد، فتعرف دائمًا أين وصل كل تعيين." },
      { t: "القرار لك", b: "أنت من يختار من يقابل ومن يوظّف. ونحن ننظّم العملية حول قرارك." },
      { t: "إجراءات تناسب الوجهة", b: "لكل دولة قواعدها في التصاريح والتأشيرات. نتبع القاعدة المنطبقة على تعيينك." },
    ],
    cta: "ناقش احتياجاتك من التوظيف",
  },
  agencies: {
    title: "لوكالات التوظيف",
    lead: "أدخل مترشحيك في عملية منظمة وابقَ مطّلعًا على ملفاتك.",
    points: [
      { t: "ملفاتك تبقى لك", b: "تعمل كل وكالة مع مترشحيها فقط، ولا ترى الوكالات سجلات بعضها." },
      { t: "متابعة واضحة للحالة", b: "تابع كل مترشح من التسجيل حتى الوصول، واعرف ما ينقص في كل مرحلة." },
      { t: "شروط متفق عليها كتابيًا", b: "تُتَّفق الشروط التجارية معك كتابيًا قبل بدء العمل." },
    ],
    cta: "تحدّث معنا عن الشراكة",
  },
  about: {
    title: "عن غلوب بريدج سوليوشنز",
    lead: "نربط العمال بأصحاب العمل عبر الحدود، ونُبقي كل خطوة من الإجراءات منظمة وموثّقة.",
    sections: [
      { t: "ما نقوم به", b: "تدعم غلوب بريدج سوليوشنز إجراءات التوظيف الدولي والتأشيرات. نجهّز الوثائق وننسّق مع أصحاب العمل والوكالات الشريكة ونتابع كل ملف حتى يصل المترشح ويبدأ العمل." },
      { t: "كيف نعمل", b: "لكل مترشح ملف واحد بمراحل واضحة. تُحفظ الوثائق مع حصر الوصول بمن يحتاجها، وتُسجَّل الحالات مع من غيّرها ومتى." },
      { t: "حدود دورنا", b: "لسنا جهة حكومية. لا نستطيع إصدار التأشيرات أو التصاريح ولا ضمان الموافقة عليها. نحن نرشد وننظّم، والقرار للجهات الرسمية وأصحاب العمل." },
    ],
  },
  jobs: {
    title: "الوظائف المتاحة", lead: "وظائف طلبت منّا الشركات الشريكة شغلها. يراجع فريقنا كل وظيفة قبل نشرها.",
    search: "بحث", searchLabel: "المسمى الوظيفي أو المدينة", country: "البلد", allCountries: "كل البلدان",
    results: "{n} وظيفة متاحة", result1: "وظيفة واحدة متاحة", none: "لا توجد حاليًا وظائف متاحة تطابق بحثك.",
    noneBody: "أرسل لنا بياناتك وسنتواصل معك عند توفر وظيفة مناسبة.", noneCta: "أرسل بياناتك",
    positions: "{n} شواغر", position1: "شاغر واحد", salaryHidden: "يُبلَّغ الراتب للمترشحين المختارين",
    gross: "إجمالي", net: "صافٍ", hours: "{n} ساعة أسبوعيًا", accommodation: "السكن مؤمَّن", noAccommodation: "بدون سكن",
    meals: "الوجبات مؤمَّنة", noMeals: "بدون وجبات", deadline: "آخر موعد للتقديم {date}",
    eligibility: { inside: "للمترشحين المقيمين في ألبانيا", outside: "للمترشحين المقيمين خارج ألبانيا", both: "للمترشحين داخل ألبانيا أو خارجها" } as Record<string, string>,
    view: "عرض الوظيفة", apply: "التقديم على هذه الوظيفة", back: "كل الوظائف", details: "عن الوظيفة", conditions: "الشروط",
    employerNote: "يُبلَّغ اسم الشركة المشغّلة للمترشحين المختارين.",
    disclaimer: "التقديم لا يضمن الحصول على عمل أو تصريح أو تأشيرة. الشركة المشغّلة تختار المترشحين والسلطات تقرر بشأن التصاريح.",
    prev: "السابق", next: "التالي", pageOf: "صفحة {p} من {n}", unavailable: "تعذّر تحميل قائمة الوظائف حاليًا. يرجى المحاولة لاحقًا.",
    applyMessage: "أرغب في التقديم على: {title} ({place}). مرجع الوظيفة {ref}.",
  },
  contact: {
    title: "تواصل معنا",
    lead: "أخبرنا بما تحتاجه وسنعود إليك. هذا النموذج أسرع طريقة للوصول إلينا.",
    directTitle: "تفضّل التحدث مباشرة؟", directLead: "يمكنك أيضًا التواصل معنا عبر واتساب أو البريد الإلكتروني.", whatsappLabel: "واتساب", whatsappCta: "ابدأ محادثة على واتساب", emailLabel: "البريد الإلكتروني",
    interest: "أنا مهتم بـ", name: "الاسم الكامل", email: "البريد الإلكتروني", phone: "الهاتف / واتساب (اختياري)", country: "بلد الإقامة (اختياري)", nationality: "الجنسية (اختياري)", message: "الرسالة (اختياري)",
    consent: "أوافق على أن تستخدم غلوب بريدج سوليوشنز هذه البيانات للتواصل معي بخصوص طلبي، كما هو موضح في", consentLink: "إشعار الخصوصية",
    submit: "إرسال", sending: "جارٍ الإرسال…", required: "مطلوب",
    success: "شكرًا لك. استلمنا رسالتك وسنعود إليك.", successNote: "إن لم نتواصل معك، فتأكد من صحة البريد الإلكتروني وحاول مرة أخرى.",
    errors: { generic: "تعذّر إرسال رسالتك. يرجى المحاولة بعد قليل.", network: "تعذّر الاتصال بالخادم. تحقق من الاتصال وحاول مجددًا.", rate: "رسائل كثيرة من هذا الاتصال. انتظر دقيقة ثم حاول مجددًا.", validation: "يرجى مراجعة الحقول المحددة.", consent: "يرجى الموافقة على إشعار الخصوصية للمتابعة." },
    interests: { albania_inside: "العمل في ألبانيا (أنا داخل ألبانيا)", albania_abroad: "العمل في ألبانيا (من الخارج)", romania: "العمل في رومانيا", canada_job_search: "البحث عن عمل في كندا", tourist_visa: "تأشيرة سياحة أوروبية", employer: "توظيف عمال (شركة)", agency: "شراكة (وكالة توظيف)", other: "أمر آخر" } as Record<Interest, string>,
  },
  privacy: {
    title: "إشعار الخصوصية", updated: "آخر تحديث: {d}",
    sections: [
      { t: "من نحن", b: "تدير شركة غلوب بريدج سوليوشنز SHPK (“نحن”) هذا الموقع." },
      { t: "ما الذي نجمعه", b: "عبر نموذج التواصل: اسمك وبريدك الإلكتروني، وإن اخترت ذلك: رقم هاتفك وبلد إقامتك ورسالتك. ونسجّل أيضًا وقت موافقتك على هذا الإشعار والنسخة التي وافقت عليها." },
      { t: "لماذا نستخدمها", b: "للرد على طلبك ومناقشة خدمة التوظيف أو التأشيرة التي سألت عنها. لا نبيع بياناتك ولا نستخدمها في تسويق غير مرتبط بطلبك." },
      { t: "من يستطيع الاطلاع عليها", b: "أعضاء فريقنا المصرّح لهم فقط، ويقتصر الوصول على من يحتاجها للرد عليك." },
      { t: "مدة الاحتفاظ", b: "فقط بالقدر اللازم للرد عليك ولأي خدمة تطلبها. يمكنك أن تطلب منا حذف طلب التواصل في أي وقت." },
      { t: "حقوقك", b: "يمكنك أن تطلب الاطلاع على البيانات التي قدّمتها أو تصحيحها أو حذفها، أو سحب موافقتك، بالتواصل معنا عبر نموذج التواصل مع ذكر هذا الطلب." },
      { t: "ملفات تعريف الارتباط", b: "لا يضع هذا الموقع أي ملفات تتبّع أو إعلانات." },
    ],
  },
  footer: { rights: "© {y} غلوب بريدج سوليوشنز SHPK", privacy: "إشعار الخصوصية", disclaimer: "لا نضمن الوظائف أو التأشيرات أو التصاريح." },
  notFound: { title: "الصفحة غير موجودة", body: "الصفحة التي تبحث عنها غير موجودة.", back: "العودة إلى الرئيسية" },
};

export const DICTS: Record<Locale, Dict> = { en, ar };
export type { Dict };
export const fmt = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ""));
