/**
 * The categories a job offer can be filed under. Codes are stable (stored in the database); the words people read live in each app's
 * translations. "tailor_seamstress" is one category on purpose: the trade is the same whichever the worker's sex, and a job says who it
 * is open to only through the employer's own statement (see jobs.gender_requirement), never through its category.
 */
export const JOB_CATEGORIES = [
  "tailor_seamstress", "welder", "plumber", "electrician", "mason", "carpenter", "painter", "construction_worker", "machine_operator", "cnc_operator",
  "mechanic", "driver", "warehouse", "cleaner", "cook", "waiter", "caregiver", "farm_worker", "factory_worker", "hairdresser", "sales_assistant", "security_guard", "other",
] as const;
export type JobCategory = (typeof JOB_CATEGORIES)[number];

export const JOB_APPROVAL_STATES = ["draft", "in_review", "approved"] as const;
export type JobApprovalState = (typeof JOB_APPROVAL_STATES)[number];
