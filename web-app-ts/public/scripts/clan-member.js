(() => {
    const buttons = document.querySelectorAll('[data-history-day-button]');
    const days = document.querySelectorAll('[data-history-day]');
    for (const button of buttons) {
        button.addEventListener('click', () => {
            const date = button.dataset.historyDayButton;
            for (const day of days) day.hidden = day.dataset.historyDay !== date;
            for (const item of buttons) item.setAttribute('aria-pressed', String(item === button));
        });
    }
})();
