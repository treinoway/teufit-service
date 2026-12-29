// E.164 phone: "+", a non-zero country digit, then 7 to 14 more digits (8 to 15 in all).
export const PHONE_E164_PATTERN = '^\\+[1-9][0-9]{7,14}$';

// Country code added to a number typed without "+" (Brazilian area code + 8 or 9 digits).
export const BRAZIL_COUNTRY_CODE = '55';

// Digit counts of a Brazilian number without country code: area code + landline (10) or mobile (11).
export const BRAZIL_LOCAL_PHONE_LENGTHS = [10, 11];

// Digit capacity of the "(##) #####-####" mask old mobile apps (<= 0.65.0) apply to any stored whatsapp without "(".
export const OLD_APP_WHATSAPP_MASK_DIGITS = 11;
