(() => {
  const requestForm = document.querySelector('#email-otp-request-form');
  const verifyForm = document.querySelector('#email-otp-verify-form');
  const emailInput = document.querySelector('#email-otp-email');
  const verifyEmail = document.querySelector('#email-otp-verify-email');
  const codeInput = document.querySelector('#email-otp-code');
  const status = document.querySelector('#email-otp-status');
  if (!requestForm || !verifyForm || !emailInput || !verifyEmail || !codeInput || !status) return;

  const setStatus = (message, isError = false) => {
    status.textContent = message;
    status.classList.toggle('error-message', isError);
  };

  const post = async (url, values, csrfToken) => {
    const body = new URLSearchParams(values);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRF-Token': csrfToken },
      body
    });
    let payload = {};
    try { payload = await response.json(); } catch { /* generic fallback below */ }
    return { ok: response.ok && payload.ok === true, status: response.status };
  };

  requestForm.addEventListener('submit', async event => {
    event.preventDefault();
    setStatus('');
    const csrfToken = requestForm.querySelector('input[name="_csrf"]')?.value || '';
    try {
      const result = await post('/email-otp/request', { email: emailInput.value.trim(), _csrf: csrfToken }, csrfToken);
      if (!result.ok) {
        setStatus('Unable to request a verification code. Check your email and try again.', true);
        return;
      }
      verifyEmail.value = emailInput.value.trim();
      verifyForm.hidden = false;
      codeInput.focus();
      // Generic message; do not disclose account existence or verification status.
      setStatus('If verification can proceed, a six-digit code has been requested. Enter the code here.');
    } catch {
      setStatus('Unable to request a verification code. Please try again.', true);
    }
  });

  verifyForm.addEventListener('submit', async event => {
    event.preventDefault();
    setStatus('');
    const csrfToken = verifyForm.querySelector('input[name="_csrf"]')?.value || '';
    try {
      const result = await post('/email-otp/verify', {
        email: verifyEmail.value.trim(),
        otp: codeInput.value.trim(),
        _csrf: csrfToken
      }, csrfToken);
      if (!result.ok) {
        setStatus(result.status === 429
          ? 'Too many attempts. Please wait and try again.'
          : 'The code is invalid or expired. Request a new code and try again.', true);
        return;
      }
      setStatus('Verification successful. Signing you in…');
      window.location.assign('/');
    } catch {
      setStatus('Unable to verify the code. Please try again.', true);
    }
  });
})();
