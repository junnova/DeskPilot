import React, { useLayoutEffect, useRef } from 'react';
import { useI18n } from '../lib/i18n';

export type ExitConfirmationMode = 'exit-app' | 'disconnect';

export const ExitConfirmation: React.FC<{
  mode?: ExitConfirmationMode;
  onCancel: () => void;
  onConfirm: () => void;
}> = ({ mode = 'exit-app', onCancel, onConfirm }) => {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const previousFocus = document.activeElement;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
    return () => {
      if (dialog?.open) {
        dialog.close();
      }
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialogRef}
      className="exit-confirmation"
      aria-labelledby="exit-confirmation-title"
      aria-describedby="exit-confirmation-description"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      onClick={(event) => {
        const dialog = dialogRef.current;
        if (!dialog || event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        const outside =
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom;
        if (outside) onCancel();
      }}
    >
      <h3 id="exit-confirmation-title">
        {mode === 'disconnect'
          ? t('Disconnect from this host?', '退出当前连接？')
          : t('Leave DeskPilot?', '退出 DeskPilot？')}
      </h3>
      <p id="exit-confirmation-description">
        {mode === 'disconnect'
          ? t(
              'You will return to the pairing screen. Tasks on your computer will keep running.',
              '退出后返回配对页，电脑端的任务会继续运行。',
            )
          : t(
              'Tasks on your computer will keep running, and DeskPilot will auto-reconnect next time.',
              '退出后电脑端的任务会继续运行，下次打开仍会自动连接。',
            )}
      </p>
      <div className="exit-confirmation-actions">
        <button type="button" className="btn-secondary" autoFocus onClick={onCancel}>
          {t('Cancel', '取消')}
        </button>
        <button type="button" className="btn-decline" onClick={onConfirm}>
          {mode === 'disconnect' ? t('Disconnect', '确认断开') : t('Leave', '确认退出')}
        </button>
      </div>
    </dialog>
  );
};
