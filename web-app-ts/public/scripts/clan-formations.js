(() => {
    const data = JSON.parse(document.getElementById('formation-data').value);
    const template = document.getElementById('formation-row-template');
    const sourceError = document.getElementById('formation-source-error');
    const damageFormat = new Intl.NumberFormat('ja-JP');

    function element(tag, text, className) {
        const node = document.createElement(tag);
        if (text) node.textContent = text;
        if (className) node.className = className;
        return node;
    }

    function button(text, onClick, className = 'btn') {
        const node = element('button', text, className);
        node.type = 'button';
        node.addEventListener('click', onClick);
        return node;
    }

    function input(label, value, numeric = false) {
        const node = element('input', '', 'formation-input');
        node.type = 'text';
        node.value = value;
        node.setAttribute('aria-label', label);
        if (numeric) node.inputMode = 'numeric';
        return node;
    }

    async function request(path, bossIndex, values) {
        const response = await fetch('/clan-formations/' + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...values, memberId: data.memberId, yearmonth: data.yearmonth, bossIndex })
        });
        if (response.status === 204) return null;
        const isJson = response.headers.get('content-type')?.includes('application/json');
        if (!isJson) throw new Error('サーバーからの応答を確認できませんでした。');
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '編成登録の処理に失敗しました。');
        return result;
    }

    for (const group of document.querySelectorAll('[data-formation-boss]')) {
        const bossIndex = Number(group.dataset.formationBoss);
        const empty = group.querySelector('[data-formation-empty]');

        function updateEmpty() {
            empty.hidden = !!group.querySelector('.formation-row');
        }

        function addRow(original) {
            const row = template.content.firstElementChild.cloneNode(true);
            const source = row.querySelector('[data-source]');
            const party = row.querySelector('[data-party]');
            const damage = row.querySelector('[data-damage]');
            const actions = row.querySelector('[data-actions]');
            const message = row.querySelector('[data-error]');
            let saved = original;

            async function work(callback) {
                if (row.getAttribute('aria-busy') === 'true') return;
                const controls = Array.from(row.querySelectorAll('button:not(:disabled), input:not(:disabled)'));
                row.setAttribute('aria-busy', 'true');
                controls.forEach(control => { control.disabled = true; });
                message.textContent = '';
                try {
                    await callback();
                } catch (error) {
                    message.textContent = error instanceof Error ? error.message : '編成登録の処理に失敗しました。';
                } finally {
                    row.removeAttribute('aria-busy');
                    controls.forEach(control => { control.disabled = false; });
                }
            }

            function renderParty(characters, rental, toggle) {
                if (characters.length === 0) {
                    party.textContent = '編成なし';
                    return;
                }
                party.replaceChildren(...characters.map((character, i) => {
                    const selected = character.name === rental;
                    const item = toggle ? button('', () => toggle(character.name, i), 'formation-character') : element('span', '', 'formation-character');
                    const description = selected ? `${character.name}（レンタル）` : character.name;
                    item.title = description;
                    item.setAttribute('aria-label', toggle ? character.name : description);
                    if (toggle) item.setAttribute('aria-pressed', String(selected));
                    else item.setAttribute('role', 'img');
                    if (character.imageUrl) {
                        const image = element('img');
                        image.src = character.imageUrl;
                        image.alt = '';
                        item.append(image);
                    } else {
                        const placeholder = element('span', '?', 'formation-character-placeholder');
                        placeholder.setAttribute('aria-hidden', 'true');
                        item.append(placeholder);
                    }
                    if (selected) {
                        const badge = element('span', 'レンタル', 'formation-rental');
                        badge.setAttribute('aria-hidden', 'true');
                        item.append(badge);
                    }
                    return item;
                }));
            }

            function view(focus = false) {
                source.replaceChildren();
                if (saved.sourceId) {
                    const link = element('a', 'タイムライン');
                    link.href = '/board/' + encodeURIComponent(saved.sourceId);
                    source.append(link);
                } else {
                    source.textContent = saved.party.length ? 'コピー元を表示できません' : '未指定';
                }
                renderParty(saved.party, saved.rental);
                damage.textContent = damageFormat.format(saved.damage);
                if (data.editable) {
                    actions.replaceChildren();
                    message.textContent = '';
                    const edit = button('編集', () => editRow());
                    actions.append(edit, button('削除', () => {
                        if (!window.confirm('この編成登録を削除しますか？')) return;
                        work(async () => {
                            await request('delete', bossIndex, { id: saved.id, version: saved.version });
                            row.remove();
                            updateEmpty();
                            (group.querySelector('.formation-actions button') || document.getElementById('formation-member')).focus();
                        });
                    }));
                    if (focus) edit.focus();
                }
            }

            function editRow() {
                let rental = saved.rental;
                const damageInput = input('登録ダメージ', damageFormat.format(saved.damage), true);
                damage.replaceChildren(damageInput);

                function drawParty() {
                    renderParty(saved.party, rental, (name, i) => {
                        rental = rental === name ? null : name;
                        drawParty();
                        party.children[i].focus();
                    });
                }

                actions.replaceChildren(
                    button('保存', () => work(async () => {
                        const result = await request('save', bossIndex, {
                            id: saved.id,
                            version: saved.version,
                            damage: damageInput.value,
                            rental
                        });
                        saved = result.row;
                        if (result.sourceError) sourceError.textContent = result.sourceError;
                        view(true);
                        message.textContent = '保存しました。';
                    }), 'btn btn-primary'),
                    button('破棄', () => view(true))
                );
                message.textContent = '';
                drawParty();
                damageInput.focus();
            }

            group.append(row);
            view();
        }

        for (const row of data.rows.filter(row => row.bossIndex === bossIndex)) addRow(row);
        updateEmpty();
    }
})();
