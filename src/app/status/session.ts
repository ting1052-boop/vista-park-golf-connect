import { parseResidentAccounts } from "@/lib/resident-status";

export const RESIDENT_COOKIE = "vista_resident";
export const RESIDENT_COOKIE_DAYS = 30;

export function residentConfig() {
  return {
    accounts: parseResidentAccounts(process.env.RESIDENT_VIEW_ACCOUNTS),
    secret: process.env.RESIDENT_VIEW_SECRET ?? ""
  };
}
