(function () {
  document.getElementById('roomCode').textContent = WOF.room;
  const socket = WOF.connect('designer', null, onState);

  const $text = document.getElementById('text');
  const $category = document.getElementById('category');
  const $preview = document.getElementById('preview');
  const $previewMsg = document.getElementById('previewMsg');
  const $save = document.getElementById('save');
  const $clear = document.getElementById('clear');
  const $delete = document.getElementById('delete');
  const $list = document.getElementById('puzzles');
  const $editTitle = document.getElementById('editTitle');
  const $setSelect = document.getElementById('setSelect');
  const $newSetBtn = document.getElementById('newSetBtn');
  const $deleteSetBtn = document.getElementById('deleteSetBtn');
  const $exportSetBtn = document.getElementById('exportSetBtn');
  const $importSetBtn = document.getElementById('importSetBtn');
  const $importSetFile = document.getElementById('importSetFile');
  const $listHeading = document.getElementById('listHeading');

  let editingId = null;
  let allPuzzles = [];
  let allSets = [];
  let activeSetId = null;

  function renderPreview(cache) {
    $preview.innerHTML = '';
    const caps = (WOF.state && WOF.state.config && WOF.state.config.rowCaps) || [12, 14, 14, 12];
    for (let r = 0; r < 4; r++) {
      const cap = caps[r];
      const colOffset = (14 - cap) / 2;
      for (let c = 0; c < 14; c++) {
        const d = document.createElement('div');
        d.className = 'cell';
        if (c < colOffset || c >= 14 - colOffset) {
          d.classList.add('blank');
        } else if (cache && cache[r] && cache[r][c]) {
          d.textContent = cache[r][c];
          d.classList.add('empty');
        }
        $preview.appendChild(d);
      }
    }
  }

  function refreshPreview() {
    socket.emit('designer:preview', { text: $text.value }, (res) => {
      if (res && res.ok) {
        renderPreview(res.cache);
        $previewMsg.textContent = '';
        $previewMsg.classList.remove('error');
      } else {
        renderPreview(null);
        $previewMsg.textContent = res && res.error ? res.error : '';
        $previewMsg.classList.add('error');
      }
    });
  }

  function loadPuzzle(p) {
    editingId = p.id;
    $text.value = p.text;
    $category.value = p.category;
    $editTitle.textContent = 'Edit puzzle';
    $delete.hidden = false;
    refreshPreview();
    highlightList();
  }

  function clearForm() {
    editingId = null;
    $text.value = '';
    $category.value = '';
    $editTitle.textContent = 'New puzzle';
    $delete.hidden = true;
    renderPreview(null);
    $previewMsg.textContent = '';
    highlightList();
  }

  function highlightList() {
    [...$list.children].forEach((li) => {
      li.classList.toggle('active', li.dataset.id === editingId);
    });
  }

  function renderSets() {
    $setSelect.innerHTML = '';
    for (const s of allSets) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = `${s.name} (${s.count})`;
      if (s.id === activeSetId) opt.selected = true;
      $setSelect.appendChild(opt);
    }
    const active = allSets.find((s) => s.id === activeSetId);
    $listHeading.textContent = active ? `Puzzles in “${active.name}”` : 'All puzzles';
    $deleteSetBtn.disabled = allSets.length <= 1;
  }

  function applyPayload(res) {
    if (res && Array.isArray(res.sets)) allSets = res.sets;
    if (res && res.activeSetId) activeSetId = res.activeSetId;
    renderSets();
    if (res && Array.isArray(res.puzzles)) renderList(res.puzzles);
  }

  $setSelect.addEventListener('change', () => {
    const setId = $setSelect.value;
    if (!setId || setId === activeSetId) return;
    socket.emit('designer:loadSet', { setId }, (res) => {
      if (res && res.ok) { clearForm(); applyPayload(res); }
      else modalAlert((res && res.error) || 'Failed to load set', { title: 'Load failed' });
    });
  });

  $newSetBtn.addEventListener('click', async () => {
    const name = await modalPrompt('Name for the new puzzle set:', { title: 'New puzzle set', okText: 'Create' });
    if (!name) return;
    socket.emit('designer:createSet', { name }, (res) => {
      if (res && res.ok) { clearForm(); applyPayload(res); }
      else modalAlert((res && res.error) || 'Failed to create set', { title: 'Create failed' });
    });
  });

  $deleteSetBtn.addEventListener('click', async () => {
    const active = allSets.find((s) => s.id === activeSetId);
    if (!active) return;
    const ok = await modalConfirm(`Delete the puzzle set "${active.name}" and all its puzzles?`,
      { title: 'Delete puzzle set', okText: 'Delete', danger: true });
    if (!ok) return;
    socket.emit('designer:deleteSet', { setId: activeSetId }, (res) => {
      if (res && res.ok) { clearForm(); applyPayload(res); }
      else modalAlert((res && res.error) || 'Failed to delete set', { title: 'Delete failed' });
    });
  });

  $exportSetBtn.addEventListener('click', () => {
    const setId = $setSelect.value || activeSetId;
    socket.emit('designer:exportSet', { setId }, (res) => {
      if (!res || !res.ok) { modalAlert((res && res.error) || 'Export failed.', { title: 'Export failed' }); return; }
      const safeName = (res.set.name || 'puzzle-set').replace(/[^\w.-]+/g, '_');
      const blob = new Blob([JSON.stringify(res.set, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeName}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });
  });

  $importSetBtn.addEventListener('click', () => $importSetFile.click());
  $importSetFile.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch (err) {
      modalAlert('Not a valid JSON file: ' + err.message, { title: 'Import failed' });
      return;
    }
    if (!parsed || !Array.isArray(parsed.puzzles)) {
      modalAlert('Expected a file with {"name": "...", "puzzles": [...]}', { title: 'Import failed' });
      return;
    }
    const name = (parsed.name || file.name.replace(/\.json$/i, '')).trim();
    const ok = await modalConfirm(`Import "${name}" with ${parsed.puzzles.length} puzzle(s) as a new set?`,
      { title: 'Import puzzle set', okText: 'Import' });
    if (!ok) return;
    socket.emit('designer:importSet', { name, puzzles: parsed.puzzles }, (res) => {
      if (!res || !res.ok) { modalAlert((res && res.error) || 'Import failed.', { title: 'Import failed' }); return; }
      clearForm();
      applyPayload(res);
      modalAlert(`Imported ${res.importedCount} puzzle(s) into "${res.setName}".`, { title: 'Import complete' });
    });
  });

  function renderList(puzzles) {
    allPuzzles = puzzles;
    $list.innerHTML = '';
    for (const p of puzzles) {
      const li = document.createElement('li');
      li.dataset.id = p.id;
      const main = document.createElement('div');
      main.className = 'puzzle-main';
      main.innerHTML =
        `<span class="t">${escapeHtml(p.text)}</span><span class="meta">${escapeHtml(p.category)}</span>`;
      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'primary small';
      loadBtn.textContent = 'Load';
      loadBtn.addEventListener('click', (e) => { e.stopPropagation(); loadPuzzle(p); });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger small';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ok = await modalConfirm(`Delete "${p.text}"?`, { title: 'Delete puzzle', okText: 'Delete', danger: true });
        if (!ok) return;
        socket.emit('designer:delete', { id: p.id }, (res) => {
          if (res && res.ok) {
            renderList(res.puzzles);
            if (editingId === p.id) clearForm();
          }
        });
      });
      li.appendChild(main);
      li.appendChild(loadBtn);
      li.appendChild(delBtn);
      $list.appendChild(li);
    }
    highlightList();
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  }

  $text.addEventListener('input', refreshPreview);

  $save.addEventListener('click', () => {
    socket.emit(
      'designer:save',
      { id: editingId, category: $category.value, text: $text.value },
      (res) => {
        if (res && res.ok) {
          applyPayload(res);
          clearForm();
        } else {
          $previewMsg.textContent = (res && res.error) || 'save failed';
          $previewMsg.classList.add('error');
        }
      }
    );
  });

  $clear.addEventListener('click', clearForm);

  $delete.addEventListener('click', async () => {
    if (!editingId) return;
    const ok = await modalConfirm('Delete this puzzle?', { title: 'Delete puzzle', okText: 'Delete', danger: true });
    if (!ok) return;
    socket.emit('designer:delete', { id: editingId }, (res) => {
      if (res && res.ok) {
        applyPayload(res);
        clearForm();
      }
    });
  });

  const $gameLock = document.getElementById('gameLock');
  function onState(s) {
    if (s.puzzles) renderList(s.puzzles);
    // Hide the designer while a game is in progress so the audience can't read
    // the puzzle answers over the host's shoulder. 'lobby' and 'over' are the
    // only safe phases.
    const locked = s.phase && s.phase !== 'lobby' && s.phase !== 'over';
    $gameLock.hidden = !locked;
    document.body.classList.toggle('locked', !!locked);
  }

  // Show the empty 4x14 preview grid immediately so the designer doesn't look
  // broken before the first puzzle is loaded or typed in.
  renderPreview(null);

  // request initial list in case we beat the first state push
  socket.on('connect', () => {
    socket.emit('designer:list', null, (res) => { if (res) applyPayload(res); });
  });

  // ---- MCP info panel: substitute this server's real URL into examples ----
  (function fillMcpInfo() {
    const base = window.location.origin;
    const url = base + '/mcp';
    const $mcpUrl = document.getElementById('mcpUrl');
    if ($mcpUrl) $mcpUrl.textContent = 'POST ' + url;
    const $copy = document.getElementById('copyMcpUrl');
    if ($copy) {
      $copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(url);
          const prev = $copy.textContent;
          $copy.textContent = 'Copied';
          setTimeout(() => { $copy.textContent = prev; }, 1200);
        } catch (_) {
          $copy.textContent = 'Copy failed';
        }
      });
    }
    ['mcpConfig', 'mcpExampleList', 'mcpExampleSave'].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      const code = el.querySelector('code') || el;
      code.textContent = code.textContent.replace(/https:\/\/example\.invalid\/mcp/g, url);
    });
  })();
})();
