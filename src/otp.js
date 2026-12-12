/**
 * Extracts verification / OTP codes and verification magic links from email content.
 * Designed to highlight 4-8 digit codes (e.g. Anthropic/Claude login codes, GitHub, OpenAI)
 * while avoiding false positives such as CSS colors, years, or phone numbers.
 */

function stripHtmlToText(html = '') {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractVerificationInfo({ subject = '', text = '', html = '' }) {
  const cleanText = (text || stripHtmlToText(html)).replace(/\r\n/g, '\n');
  const combined = `${subject}\n${cleanText}`;

  let otpCode = null;

  // 1. High-confidence contextual patterns (English & Portuguese)
  const contextualPatterns = [
    /(?:verification|login|sign[-\s]?in|security|one[-\s]?time|confirm(?:ation)?|auth(?:entication)?|c[oó]digo|verifica[çc][aã]o|acesso|otp|pin|passcode|token)[^\n:]{0,50}[:\s\-–—]+([0-9]{4,8}|[A-Z0-9]{3,4}-[A-Z0-9]{3,4})\b/i,
    /\b([0-9]{6})\b(?=\s*(?:is your|é o seu|verification|login|c[oó]digo|code|expires|expira))/i,
    /(?:enter|use|insira|introduza|digite)[^\n]{0,35}\b([0-9]{6})\b/i,
    // Standalone 6-digit code on its own line
    /(?:^|\n)\s*([0-9]{6})\s*(?:\n|$)/,
  ];

  for (const regex of contextualPatterns) {
    const match = combined.match(regex);
    if (match && match[1]) {
      const candidate = match[1].trim();
      // Reject common non-OTP 4-digit years if it's 4 digits
      if (/^(19|20)\d{2}$/.test(candidate)) continue;
      otpCode = candidate;
      break;
    }
  }

  // 2. Fallback: look for hyphenated or 6-8 digit numeric code if email looks like verification
  if (!otpCode && /(verif|code|c[oó]digo|otp|login|sign in|confirm|claude|anthropic)/i.test(combined)) {
    const fallbackMatch = cleanText.match(/\b([0-9]{6,8})\b/);
    if (fallbackMatch) {
      otpCode = fallbackMatch[1];
    }
  }

  // 3. Extract verification / magic login URL if present
  let verificationUrl = null;
  const urlSource = html || cleanText;
  const urlRegex = /https?:\/\/[^\s"'<>()]+/gi;
  const urls = urlSource.match(urlRegex) || [];
  const priorityKeywords = /(verify|confirm|magic|login|signin|auth|activate|token=|code=)/i;

  for (const rawUrl of urls) {
    const cleaned = rawUrl.replace(/[.,;!?]+$/, '');
    if (priorityKeywords.test(cleaned) && !/\.(png|jpg|jpeg|gif|svg|css|woff2?)$/i.test(cleaned)) {
      verificationUrl = cleaned;
      break;
    }
  }

  return { otpCode, verificationUrl };
}

export function buildSnippet(text = '', html = '', maxLen = 140) {
  const source = (text || stripHtmlToText(html)).replace(/\s+/g, ' ').trim();
  if (source.length <= maxLen) return source;
  return `${source.slice(0, maxLen - 1)}…`;
}
