import API_CONFIG from '../config/api';
import { auth } from '../config/firebase';

/**
 * Downloads the marked/annotated pages for a session as a single multi-page PDF.
 */
export async function downloadMarkedSessionPdf(sessionId: string): Promise<void> {
  if (!sessionId) {
    throw new Error('Missing session ID for PDF export');
  }

  const headers: Record<string, string> = {};
  try {
    const user = auth?.currentUser;
    if (user) {
      const token = await user.getIdToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
  } catch (err) {
    console.warn('[PDF-EXPORT] Could not attach auth token:', err);
  }

  const url = `${API_CONFIG.BASE_URL}/api/messages/session/${encodeURIComponent(sessionId)}/export-pdf`;
  const response = await fetch(url, {
    method: 'GET',
    headers
  });

  if (!response.ok) {
    let message = `Failed to export PDF (${response.status})`;
    try {
      const errJson = await response.json();
      if (errJson?.error) message = errJson.error;
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(message);
  }

  const blob = await response.blob();
  const disposition = response.headers.get('Content-Disposition') || '';
  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const asciiMatch = disposition.match(/filename="?([^";]+)"?/i);
  const filename = (utf8Match?.[1] ? decodeURIComponent(utf8Match[1]) : asciiMatch?.[1]) || 'Marked_Paper.pdf';

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 10000);
}
