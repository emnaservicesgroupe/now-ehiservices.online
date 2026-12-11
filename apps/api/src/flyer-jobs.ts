/**
 * The job offers from Globe Bridge's marketing flyers (December 2026), as job-order rows.
 * Loaded by `seed-flyer-jobs.ts` as DRAFTS under one employer the owner picks; staff review each one in the CRM
 * (employer, wording, eligibility) and publish it there. Nothing here is published automatically.
 *
 * Where a flyer is silent the field stays null (city, gross/net, meals, hours) rather than guessed.
 * `salaryPublic` is true because every flyer prints its salary.
 */
export type FlyerJob = {
  key: string;            // stable id, used to skip a job that was already loaded
  title: string; titleAr: string;
  country: string; city: string | null; positions: number;
  salaryMin: number | null; salaryMax: number | null; currency: string | null; grossNet: "gross" | "net" | null;
  hoursPerWeek: number | null; accommodation: boolean | null; meals: boolean | null;
  eligibility: "inside" | "outside" | "both";
  description: string;
  /** Flyer text that restricts applicants by nationality or sex: staff must confirm it before publishing. */
  needsReview?: string;
};

const eur = (min: number, max = min) => ({ salaryMin: min, salaryMax: max, currency: "EUR", grossNet: null });

export const FLYER_JOBS: FlyerJob[] = [
  { key: "pizza-maker", title: "Pizza maker", titleAr: "صانع بيتزا", country: "AL", city: null, positions: 1, ...eur(600),
    hoursPerWeek: null, accommodation: true, meals: null, eligibility: "both",
    description: "Pizza maker for a restaurant in Albania. Salary €600 per month. Accommodation provided." },
  { key: "warehouse-poland", title: "Manual packer / warehouse worker", titleAr: "عامل تعبئة / عامل مستودع", country: "PL", city: "Radzymin",
    positions: 5, salaryMin: 5200, salaryMax: 8500, currency: "PLN", grossNet: "net",
    hoursPerWeek: null, accommodation: true, meals: null, eligibility: "outside",
    description: [
      "Modern warehouse near Radzymin (Masovian Voivodeship), Poland. 3 to 5 places for the trial group.",
      "Work: mixing non-alcoholic drinks on pallets, labelling bottles, packing bottles into cartons, wrapping pallets, feeding machines; order picking of food products with a warehouse scanner.",
      "Conditions: about 18°C, standing work, 2 shifts including nights, canteen with discounted hot meals. Umowa zlecenie (civil-law contract) with social security and health insurance.",
      "Pay: 24 PLN net per hour during training, then 24 to 32 PLN net per hour depending on performance; about 5,200 to 8,500 PLN net per month. Paid by the 15th of the following month; an advance is possible after one week.",
      "Hours: at least 200 hours a month (usually 220 to 240). Permanent or rotational work possible.",
      "Accommodation: rooms for 2 to 4 people, 750 PLN per month, transport to and from work provided. Support with employment and residence legalisation in Poland.",
      "Requirements: good physical fitness and manual skills, able to work standing and on night shifts, communicative English.",
      "Applicants: nationals of Asian countries (Bangladesh, India, Nepal, Sri Lanka, Philippines, Vietnam, Indonesia, Pakistan, Uzbekistan, Kyrgyzstan, Kazakhstan, Tajikistan, Malaysia, Thailand, Mongolia, Myanmar and other selected Asian nationalities).",
    ].join("\n\n"),
    needsReview: "Restricted to listed Asian nationalities." },
  { key: "sign-maker-shkoder", title: "3D letter sign maker", titleAr: "صانع لافتات بحروف ثلاثية الأبعاد", country: "AL", city: "Shkodër", positions: 1, ...eur(600, 750),
    hoursPerWeek: null, accommodation: true, meals: true, eligibility: "both",
    description: [
      "1 vacancy in Shkodër, Albania. 8 to 10 hours a day, 6 days a week. One-year contract. Food and accommodation provided.",
      "Skills: experience with plexiglass / acrylic signage; measuring, cutting, shaping, bending and assembling acrylic; illuminated and non-illuminated 3D letters; reading measurements and technical drawings; precise assembly and professional finishing. LED installation experience is an advantage.",
    ].join("\n\n") },
  { key: "nannies", title: "Experienced nanny", titleAr: "مربية أطفال ذات خبرة", country: "AL", city: null, positions: 3, ...eur(600),
    hoursPerWeek: null, accommodation: true, meals: null, eligibility: "outside",
    description: "3 experienced nannies. English-speaking, with good childcare experience. Salary €600 per month, accommodation provided, plus €100 per month food allowance.\n\nApplicants: Filipino women.",
    needsReview: "Restricted by nationality and sex (Filipino women)." },
  { key: "garden-worker", title: "Garden worker", titleAr: "عامل حدائق", country: "AL", city: null, positions: 1, ...eur(600),
    hoursPerWeek: null, accommodation: true, meals: true, eligibility: "both",
    description: "Garden worker in Albania. Salary €600 per month; accommodation and food provided by the company.\n\nRequirements: gardening experience is an advantage; motivation and willingness to work; reliability and punctuality; ability to work in a team." },
  { key: "greenhouse-welder", title: "Greenhouse welder", titleAr: "لحّام بيوت بلاستيكية", country: "AL", city: null, positions: 1, ...eur(600),
    hoursPerWeek: null, accommodation: true, meals: true, eligibility: "both",
    description: "Welder for greenhouse structures in Albania. Salary €600 per month; accommodation and food provided." },
  { key: "greenhouse-installer", title: "Greenhouse installer", titleAr: "مركّب بيوت بلاستيكية", country: "AL", city: null, positions: 1, ...eur(600),
    hoursPerWeek: null, accommodation: true, meals: true, eligibility: "both",
    description: "Installer of greenhouse structures and covers in Albania. Salary €600 per month; accommodation and food provided." },
  { key: "luxury-watchmaker", title: "Luxury watchmaker", titleAr: "صانع ساعات فاخرة", country: "AL", city: null, positions: 1, ...eur(1500),
    hoursPerWeek: 40, accommodation: true, meals: true, eligibility: "outside",
    description: "Luxury watchmaker in Albania, for candidates outside Albania. €1,500 per month, 8 hours a day, accommodation and food provided.\n\nMandatory hands-on experience with Patek Philippe, Audemars Piguet or Vacheron Constantin. CV, portfolio and a practical working video are required." },
  { key: "seamstress-lezhe", title: "Seamstress", titleAr: "خيّاطة", country: "AL", city: "Lezhë", positions: 10, ...eur(500),
    hoursPerWeek: null, accommodation: true, meals: null, eligibility: "both",
    description: "10 seamstresses in Lezhë, Albania. €500 per month, accommodation provided plus €100 food allowance, one day off per week. Experience preferred." },
  { key: "elder-caregiver-tirana", title: "Elder caregiver", titleAr: "مقدّم رعاية لكبار السن", country: "AL", city: "Tirana", positions: 1, ...eur(800),
    hoursPerWeek: 40, accommodation: true, meals: true, eligibility: "outside",
    description: "Elder caregiver in Tirana. €800 per month, 8 hours a day, accommodation and one meal a day.\n\nApplicants: Indonesian or Filipino nationality.",
    needsReview: "Restricted by nationality (Indonesian or Filipino)." },
  { key: "beauty-specialist-shkoder", title: "Beauty salon specialist", titleAr: "أخصائية صالون تجميل", country: "AL", city: "Shkodër", positions: 1, ...eur(800),
    hoursPerWeek: 40, accommodation: true, meals: true, eligibility: "outside",
    description: "Beauty salon specialist in Shkodër. €800 per month, 8 hours a day, accommodation and one meal a day.\n\nApplicants: Filipino nationality.",
    needsReview: "Restricted by nationality (Filipino)." },
  { key: "marble-cnc-tirana", title: "Marble CNC operator (Donatoni Jet 635)", titleAr: "مشغّل آلة رخام CNC (دوناتوني Jet 635)", country: "AL", city: "Tirana", positions: 1, ...eur(1000),
    hoursPerWeek: 40, accommodation: true, meals: true, eligibility: "outside",
    description: "Operator for a Donatoni Jet 635 CNC (2017) cutting marble, in Tirana. €1,000 per month, 8 hours a day, accommodation and one meal a day.\n\nApplicants: Indonesian or Filipino nationality.",
    needsReview: "Restricted by nationality (Indonesian or Filipino)." },
  { key: "welding-laser-assistant", title: "Welding and laser machine assistant", titleAr: "مساعد لحام وماكينات ليزر", country: "AL", city: null, positions: 2, ...eur(600),
    hoursPerWeek: 40, accommodation: null, meals: null, eligibility: "both",
    description: "1 to 2 workers. €600 per month, 40 hours a week. No experience required: training on the welding and laser machines is provided. During the first year a raise of €50 is possible every 3 months, depending on performance and progress. We are looking for serious, committed workers who are ready to learn." },
  { key: "waitress", title: "Waitress", titleAr: "نادلة", country: "AL", city: null, positions: 1, ...eur(550),
    hoursPerWeek: null, accommodation: true, meals: null, eligibility: "both",
    description: "Waitress in Albania. €550 per month, 8 hours a day, accommodation provided." },
];
