(() => {
  const body = document.body;
  const savedTheme = localStorage.getItem('aau-forum-theme');
  if (savedTheme === 'dark') body.classList.add('dark-mode');

  document.querySelector('[data-theme-toggle]')?.addEventListener('click', () => {
    body.classList.toggle('dark-mode');
    localStorage.setItem('aau-forum-theme', body.classList.contains('dark-mode') ? 'dark' : 'light');
  });

  const socket = typeof io === 'function' ? io() : null;
  const csrfToken = document.querySelector('input[name="_csrf"]')?.value || '';

  // Multipart forms need a JavaScript-submitted FormData body so CSRF can be checked before Multer writes files.
  document.querySelectorAll('form[enctype="multipart/form-data"]').forEach(form => {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const formData = new FormData(form);
      const token = String(formData.get('_csrf') || csrfToken || '');
      formData.set('_csrf', token);
      try {
        const response = await fetch(form.action, {
          method: (form.method || 'POST').toUpperCase(),
          body: formData,
          headers: { 'X-CSRF-Token': token }
        });
        window.location.href = response.url || form.action;
      } catch {
        // Keep the existing form and data in place; do not bypass CSRF or retry without protection.
      }
    });
  });
  const countBadge = document.querySelector('[data-notification-count]');
  const sound = () => window.playDing?.();
  const formatDate = value => { const date = new Date(value); if (Number.isNaN(date.getTime())) return ''; const formattedDate = date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }); const time = date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }); return `${formattedDate}, ${time}`; };
  const updateBadge = count => {
    if (!countBadge) return;
    countBadge.textContent = count || '';
    countBadge.classList.toggle('hidden', !count);
  };

  const dropdown = document.querySelector('[data-notification-dropdown]');
  const list = document.querySelector('[data-notification-list]');
  const safeNavigation = window.AAUForumSafeNavigation || {};
  const safeLocalUrl = value => safeNavigation.safeLocalUrl?.(value) || null;
  const safeProfileHref = value => safeNavigation.safeProfileHref?.(value) || '#';

  const renderNotifications = notifications => {
    if (!list) return;
    const items = Array.isArray(notifications) ? notifications : [];

    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted notification-empty';
      empty.textContent = 'No notifications';
      list.replaceChildren(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of items) {
      // Explicit client allowlist; sensitive fields are neither read nor rendered.
      const source = item && typeof item === 'object' ? item : {};
      const notification = {
        id: source.id == null ? '' : String(source.id),
        text: source.text == null ? '' : String(source.text),
        createdAt: source.createdAt || null,
        link: safeLocalUrl(source.link) || '#'
      };
      const anchor = document.createElement('a');
      anchor.className = 'notification-item';
      anchor.href = notification.link;
      anchor.dataset.notificationId = notification.id;

      const text = document.createElement('span');
      text.textContent = notification.text;
      const timestamp = document.createElement('small');
      timestamp.textContent = formatDate(notification.createdAt);
      anchor.append(text, timestamp);
      fragment.append(anchor);
    }
    list.replaceChildren(fragment);
  };
  document.querySelector('[data-notifications]')?.addEventListener('click', event => { const open = dropdown?.classList.toggle('hidden') === false; event.currentTarget.setAttribute('aria-expanded', String(open)); });
  document.querySelector('[data-clear-notifications]')?.addEventListener('click', () => { renderNotifications([]); updateBadge(0); socket?.emit('notifications:clear'); });
  list?.addEventListener('click', event => { const item = event.target.closest('[data-notification-id]'); if (item) socket?.emit('notifications:remove', item.dataset.notificationId); });

  const appendMessage = payload => {
    const container = document.querySelector('#chatMessages');
    if (!container || !payload || payload.conversationId !== container.dataset.conversationId) return;
    const message = payload.message && typeof payload.message === 'object' ? payload.message : {};
    const row = document.createElement('div');
    row.className = `message ${String(message.sender?._id || '') === container.dataset.userId ? 'sent' : 'received'}`;
    row.innerHTML = `<div class="message-bubble"><span class="message-text"></span></div>`;
    row.querySelector('.message-text').textContent = message.text;
    container.appendChild(row);
    container.scrollTop = container.scrollHeight;
  };

  const appendComment = payload => {
    if (!payload || typeof payload !== 'object') return;
    const itemId = payload.itemId == null ? '' : String(payload.itemId);
    const commentsSection = [...document.querySelectorAll('[data-comments]')]
      .find(element => element.dataset.comments === itemId);
    const comments = commentsSection?.querySelector('.comment-list');
    if (!comments) return;

    const comment = payload.comment || {};
    const user = comment.user && typeof comment.user === 'object' ? comment.user : {};
    const card = document.createElement('article');
    card.className = 'comment-card';
    card.dataset.commentId = comment._id == null ? '' : String(comment._id);

    const profileLink = document.createElement('a');
    profileLink.href = safeProfileHref(user._id);
    const avatar = document.createElement('img');
    avatar.className = 'avatar';
    avatar.src = '/images/default.png';
    avatar.alt = '';
    profileLink.appendChild(avatar);

    const body = document.createElement('div');
    body.className = 'comment-body';
    const meta = document.createElement('div');
    meta.className = 'comment-meta';

    const authorLink = document.createElement('a');
    authorLink.href = safeProfileHref(user._id);
    const username = document.createElement('strong');
    username.textContent = user.username == null ? 'Unknown user' : String(user.username);
    authorLink.appendChild(username);

    const timestamp = document.createElement('small');
    timestamp.textContent = formatDate(comment.createdAt);
    meta.append(authorLink, timestamp);

    const text = document.createElement('p');
    text.textContent = comment.text == null ? '' : String(comment.text);
    body.append(meta, text);
    card.append(profileLink, body);

    comments.querySelector('[data-empty-comments]')?.remove();
    comments.appendChild(card);
  };

  socket?.on('notifications:init', payload => { renderNotifications(payload.notifications || []); updateBadge(payload.count); });
  socket?.on('notification:new', payload => {
    const source = payload && typeof payload === 'object' ? payload : {};
    // Same explicit allowlist as initial rendering; arbitrary nested data is dropped.
    const notification = {
      id: source.id == null ? '' : String(source.id),
      text: source.text == null ? '' : String(source.text),
      createdAt: source.createdAt || null,
      link: safeLocalUrl(source.link) || '#',
      count: Number.isSafeInteger(source.count) && source.count >= 0 ? source.count : null
    };
    const current = list?.querySelectorAll('[data-notification-id]').length || 0;
    if (list) {
      const empty = list.querySelector('.notification-empty');
      empty?.remove();

      const anchor = document.createElement('a');
      anchor.className = 'notification-item';
      anchor.href = notification.link;
      anchor.dataset.notificationId = notification.id;

      const text = document.createElement('span');
      text.textContent = notification.text;
      const timestamp = document.createElement('small');
      timestamp.textContent = formatDate(notification.createdAt);
      anchor.append(text, timestamp);
      list.insertBefore(anchor, list.firstChild);
    }
    updateBadge(notification.count || current + 1);
    sound();
  });
  socket?.on('notification:count', payload => updateBadge(payload.count));
  socket?.on('message:new', payload => {
    appendMessage(payload);
    if (payload?.message?.sender?._id && payload.message.sender._id.toString() !== document.body.dataset.userId) sound();
  });
  socket?.on('comment:new', payload => {
    appendComment(payload);
    sound();
  });
  socket?.on('poll:update', payload => {
    document.querySelector(`[data-poll="${payload.id}"] [data-total-votes]`)?.replaceChildren(`${payload.total} votes`);
    payload.answers.forEach(answer => {
      document.querySelector(`[data-answer="${answer.id}"] [data-vote-count]`)?.replaceChildren(answer.count);
    });
  });
  socket?.on('event:attendance', payload => {
    document.querySelector(`[data-event="${payload.id}"] [data-attendee-count]`)?.replaceChildren(payload.count);
  });

  const roomId = document.body.dataset.roomId;
  const roomType = document.body.dataset.roomType;
  if (socket && roomId && roomType) socket.emit(`${roomType}:join`, roomId);
  if (socket) {
    document.querySelectorAll('[data-poll]').forEach(element => socket.emit('poll:join', element.dataset.poll));
    document.querySelectorAll('[data-event]').forEach(element => socket.emit('event:join', element.dataset.event));
  }
})();
