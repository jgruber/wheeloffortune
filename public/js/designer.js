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

  let editingId = null;
  let allPuzzles = [];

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
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!confirm(`Delete "${p.text}"?`)) return;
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
          renderList(res.puzzles);
          clearForm();
        } else {
          $previewMsg.textContent = (res && res.error) || 'save failed';
          $previewMsg.classList.add('error');
        }
      }
    );
  });

  $clear.addEventListener('click', clearForm);

  $delete.addEventListener('click', () => {
    if (!editingId) return;
    if (!confirm('Delete this puzzle?')) return;
    socket.emit('designer:delete', { id: editingId }, (res) => {
      if (res && res.ok) {
        renderList(res.puzzles);
        clearForm();
      }
    });
  });

  function onState(s) {
    if (s.puzzles) renderList(s.puzzles);
  }

  // request initial list in case we beat the first state push
  socket.on('connect', () => {
    socket.emit('designer:list', null, (res) => {
      if (res && res.puzzles) renderList(res.puzzles);
    });
  });
})();
