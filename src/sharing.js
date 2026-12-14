const $ = id => document.getElementById(id);

function button(label, action) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn small';
  b.textContent = label;
  b.onclick = action;
  return b;
}

async function copyLink(input) {
  input.select();
  const status = $('share-status');
  try {
    // IP-based HTTP origins don't have access to navigator.clipboard.
    if (navigator.clipboard) await navigator.clipboard.writeText(input.value);
    else if (!document.execCommand('copy')) throw new Error();
    status.textContent = 'Link copied.';
  } catch {
    status.textContent = 'The link is selected. Press Ctrl+C to copy it.';
  }
}

function personRow(user, rename, me = false) {
  const row = document.createElement('div');
  row.className = 'share-head person';
  row.style.setProperty('--peer-color', user.color);
  const info = document.createElement('div');
  const name = document.createElement('strong');
  name.textContent = user.name;
  const role = document.createElement('small');
  role.textContent = user.role + (me ? ' · You' : '');
  info.append(name, role);
  row.append(info);
  if (rename) row.append(button('Rename', () => {
    const form = document.createElement('form');
    form.className = 'share-head rename';
    const input = document.createElement('input');
    input.value = user.name;
    input.maxLength = 32;
    input.required = true;
    input.setAttribute('aria-label', 'Display name');
    const save = button('Save', null);
    save.type = 'submit';
    form.append(input, button('Cancel', () => form.replaceWith(row)), save);
    form.onsubmit = e => {
      e.preventDefault();
      if (!input.value.trim()) return input.focus();
      form.replaceWith(row);
      rename(input.value.trim());
    };
    row.replaceWith(form);
    input.select();
  }));
  return row;
}

function linkField(label, key) {
  const input = document.createElement('input');
  input.readOnly = true;
  input.setAttribute('aria-label', label + ' link');
  input.value = location.origin + '/#t=' + key;
  input.onclick = () => input.select();
  return input;
}

export function setupSharing({ send, handlers, app }) {
  const dialog = $('share');
  const picker = $('project-picker');
  let self;
  $('btn-share').onclick = () => {
    $('share-status').textContent = '';
    $('shared-files').open = false;
    send({ type: 'shared-files' });
    dialog.showModal();
  };
  $('share-close').onclick = () => dialog.close();
  dialog.addEventListener('keydown', event => event.stopPropagation());

  // Pasting a different invitation into this tab changes just the URL fragment.
  window.addEventListener('hashchange', () => location.reload());

  handlers['shared-files'] = ({ files }) => {
    const details = $('shared-files');
    details.querySelector('summary').textContent = 'Files guests can read (' + files.length + ')';
    details.querySelector('ul').replaceChildren(...files.map(file => {
      const item = document.createElement('li');
      item.textContent = file;
      return item;
    }));
  };

  const members = $('members');
  let roster = [];
  function renderMembers() {
    $('members-list').replaceChildren(...roster.map(user => {
      const me = user.id === self.id;
      const canRename = app.role === 'owner' || (me && !user.assigned);
      const rename = name => send({ type: 'rename', id: user.id, name });
      return personRow(user, canRename ? rename : null, me);
    }));
  }
  $('people').onclick = () => {
    $('members-status').textContent = '';
    renderMembers();
    members.showModal();
  };
  $('members-close').onclick = () => members.close();
  handlers.identity = ({ user }) => {
    self = app.user = user;
    for (const file of app.docs.values()) file.shared?.rename(user);
  };
  handlers.presence = ({ people }) => {
    if (!self) return;
    const el = $('people');
    el.hidden = false;
    el.disabled = !self.id;
    el.title = self.id ? 'People online and display names' : 'Restart the server to enable names';
    const label = document.createElement('span');
    label.textContent = self.name;
    el.replaceChildren(label, ' · ' + people.length + ' online');
    el.style.setProperty('--peer-color', self.color);
    roster = people;
    if (members.open) renderMembers();
  };

  const form = $('invite-form');
  const hint = () => {
    $('role-hint').textContent = $('invite-role').value === 'viewer'
      ? 'Viewers can read shared files and download the PDF.'
      : 'Editors can also change existing LaTeX, Markdown and bibliography files.';
  };
  $('invite-role').onchange = hint;
  hint();
  form.onsubmit = e => {
    e.preventDefault();
    const name = $('invite-name').value.trim();
    if (!name) return $('invite-name').focus();
    send({ type: 'invitation', enabled: true, role: $('invite-role').value, name });
    $('invite-name').value = '';
  };
  handlers.invitations = ({ links, invites }) => {
    $('share-status').textContent = '';
    form.hidden = !invites;
    $('general-links').open ||= !invites;
    $('named-links').replaceChildren(...(invites || []).slice().reverse().map(user => {
      const section = document.createElement('section');
      const update = (enabled, name) => send({ type: 'invitation', key: user.key, enabled, name });
      const row = personRow(user, name => update(true, name));
      const input = linkField(user.name, user.key);
      row.append(button('Revoke', () => update(false)), button('Copy link', () => copyLink(input)));
      section.append(row, input);
      return section;
    }));
    $('share-links').replaceChildren();
    for (const role of ['viewer', 'editor']) {
      const label = role === 'editor' ? 'Editor' : 'Viewer';
      const row = document.createElement('section');
      const head = document.createElement('div');
      head.className = 'share-head';
      const title = document.createElement('strong');
      title.textContent = label;
      head.append(title);
      row.append(head);
      const description = document.createElement('p');
      description.textContent = role === 'editor'
        ? 'Can also edit existing LaTeX, Markdown and bibliography files. Edits save to disk.'
        : 'Can read paper files and supporting assets, and download the PDF.';
      row.append(description);
      const update = enabled => send({ type: 'invitation', role, enabled });
      if (links[role]) {
        const input = linkField(label, links[role]);
        head.append(button('Revoke', () => update(false)), button('Copy link', () => copyLink(input)));
        row.append(input);
      } else {
        head.append(button('Create link', () => update(true)));
      }
      $('share-links').append(row);
    }
  };

  return m => {
    if (!m.remote) return;
    self = m.user;
    document.body.dataset.role = m.role;
    if (m.role !== 'owner') return;
    $('btn-share').hidden = false;
    $('share-title').textContent = 'Share ' + m.name;
    $('share-scope').textContent = m.tailnet
      ? 'Guests need Tailscale access to this computer. They cannot use your terminal or switch projects.'
      : 'These links work on this computer. Start with --remote for Tailscale access.';
    handlers.invitations(m);
    if (m.projects.length < 2) return;
    $('project-name').hidden = true;
    picker.hidden = false;
    picker.replaceChildren(...m.projects.map(({ root }, i) => {
      const name = root.split('/').pop();
      const duplicate = m.projects.some(p => p.root !== root && p.root.endsWith('/' + name));
      const item = new Option(duplicate ? root : name, i, false, root === m.root);
      item.title = root;
      return item;
    }));
    picker.title = m.root;
    picker.onchange = () => {
      const project = m.projects[picker.value];
      send({ type: 'collab-flush' });
      location.hash = 't=' + project.key;
    };
  };
}
