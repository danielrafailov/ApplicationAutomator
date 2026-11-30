/**
 * Defaults for the current audience: students looking for software engineering
 * internships. New accounts start with this preset; existing accounts can merge
 * the company list from the Job Preferences tab.
 *
 * Every board below was verified (Nov 2026) to exist and to post SWE/engineering
 * intern roles. Intern postings are seasonal, so a company with nothing open
 * today still gets checked on every search.
 */
import type { Preferences, TargetCompany } from "./types";

export const SWE_INTERN_COMPANIES: TargetCompany[] = [
  // Greenhouse
  { source: "greenhouse", slug: "databricks", name: "Databricks" },
  { source: "greenhouse", slug: "cresta", name: "Cresta" },
  { source: "greenhouse", slug: "lyft", name: "Lyft" },
  { source: "greenhouse", slug: "verkada", name: "Verkada" },
  { source: "greenhouse", slug: "doordashusa", name: "DoorDash" },
  { source: "greenhouse", slug: "coinbase", name: "Coinbase" },
  { source: "greenhouse", slug: "cloudflare", name: "Cloudflare" },
  { source: "greenhouse", slug: "affirm", name: "Affirm" },
  { source: "greenhouse", slug: "datadog", name: "Datadog" },
  { source: "greenhouse", slug: "mongodb", name: "MongoDB" },
  { source: "greenhouse", slug: "roblox", name: "Roblox" },
  { source: "greenhouse", slug: "scaleai", name: "Scale AI" },
  { source: "greenhouse", slug: "samsara", name: "Samsara" },
  { source: "greenhouse", slug: "twitch", name: "Twitch" },
  { source: "greenhouse", slug: "vercel", name: "Vercel" },
  { source: "greenhouse", slug: "riotgames", name: "Riot Games" },
  { source: "greenhouse", slug: "singlestore", name: "SingleStore" },
  { source: "greenhouse", slug: "tanium", name: "Tanium" },
  { source: "greenhouse", slug: "braze", name: "Braze" },
  { source: "greenhouse", slug: "gemini", name: "Gemini" },
  { source: "greenhouse", slug: "spacex", name: "SpaceX" },
  { source: "greenhouse", slug: "andurilindustries", name: "Anduril" },
  { source: "greenhouse", slug: "point72", name: "Point72" },
  { source: "greenhouse", slug: "drweng", name: "DRW" },
  { source: "greenhouse", slug: "waymo", name: "Waymo" },
  { source: "greenhouse", slug: "pinterest", name: "Pinterest" },
  { source: "greenhouse", slug: "figma", name: "Figma" },
  { source: "greenhouse", slug: "stripe", name: "Stripe" },
  // Ashby
  { source: "ashby", slug: "ramp", name: "Ramp" },
  { source: "ashby", slug: "notion", name: "Notion" },
  { source: "ashby", slug: "sierra", name: "Sierra" },
  { source: "ashby", slug: "decagon", name: "Decagon" },
  { source: "ashby", slug: "snowflake", name: "Snowflake" },
  // Lever
  { source: "lever", slug: "palantir", name: "Palantir" },
];

/**
 * Title filters: a posting passes when its title contains every word of at least one
 * entry. These cover the common variants ("Software Engineer, Intern", "Software
 * Engineering Internship/Co-op", "Backend Developer Intern"...). The AI scorer weeds
 * out non-software roles that slip through (e.g. "Electrical Engineer Intern").
 */
export const SWE_INTERN_TITLES = [
  "Software Intern",
  "Software Internship",
  "Software Co-op",
  "Engineer Intern",
  "Engineering Intern",
  "Engineering Internship",
  "Developer Intern",
];

/**
 * Dropped before AI scoring: grad-only roles (degree words are ignored when the title
 * also says BS/undergrad) and non-software engineering disciplines.
 */
export const SWE_INTERN_EXCLUDES = [
  "PhD",
  "Master's",
  "Masters",
  "MBA",
  "High School",
  "Electrical",
  "Mechanical",
  "Civil",
  "Hardware",
  "Manufacturing",
  "Silicon",
  "Propulsion",
  "Structures",
  "Industrialization",
  "Supplier",
  "Business",
  "Sales",
  "Support",
];

export const STUDENT_SWE_INTERN_PRESET: Partial<Preferences> = {
  titles: SWE_INTERN_TITLES,
  excludeKeywords: SWE_INTERN_EXCLUDES,
  seniority: ["intern"],
  targetCompanies: SWE_INTERN_COMPANIES,
};
