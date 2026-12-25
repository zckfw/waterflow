import type { ClipboardEvent, KeyboardEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

interface CodeInput6Props {
  disabled: boolean;
  resetSeq: number;
  hasError: boolean;
  onComplete: (code: string) => void;
}

const DIGIT_SLOTS = [0, 1, 2, 3, 4, 5] as const;

// Entrada de 6 dígitos com foco automático, colagem e supressão de gerenciadores de senha (iCloud/Chrome).
export function CodeInput6({ disabled, resetSeq, hasError, onComplete }: CodeInput6Props) {
  const [digits, setDigits] = useState<string[]>(['', '', '', '', '', '']);
  const [shaking, setShaking] = useState<boolean>(false);
  const inputsRef = useRef<Array<HTMLInputElement | null>>([null, null, null, null, null, null]);
  const prevResetRef = useRef<number>(resetSeq);

  const focusSlot = useCallback((index: number) => {
    const clamped = Math.max(0, Math.min(5, index));
    inputsRef.current[clamped]?.focus();
  }, []);

  useEffect(() => {
    focusSlot(0);
  }, [focusSlot]);

  useEffect(() => {
    if (resetSeq === prevResetRef.current) {
      return;
    }
    prevResetRef.current = resetSeq;
    setDigits(['', '', '', '', '', '']);
    focusSlot(0);

    if (hasError) {
      setShaking(true);
      const timer = window.setTimeout(() => setShaking(false), 320);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [resetSeq, hasError, focusSlot]);

  const applyDigits = useCallback(
    (next: string[], nextFocusIndex: number) => {
      setDigits(next);
      if (next.every((d) => d.length === 1)) {
        // Remove foco antes de enviar para evitar sugestão de salvar senha no iCloud/Safari.
        for (const el of inputsRef.current) {
          el?.blur();
        }
        onComplete(next.join(''));
      } else {
        focusSlot(nextFocusIndex);
      }
    },
    [focusSlot, onComplete],
  );

  const handleChange = useCallback(
    (index: number, rawValue: string) => {
      if (disabled) {
        return;
      }
      const cleaned = rawValue.replace(/\D/g, '');
      if (cleaned.length === 0) {
        const next = [...digits];
        next[index] = '';
        setDigits(next);
        return;
      }

      const next = [...digits];
      let cursor = index;
      for (const ch of cleaned) {
        if (cursor > 5) {
          break;
        }
        next[cursor] = ch;
        cursor += 1;
      }
      applyDigits(next, Math.min(5, cursor));
    },
    [disabled, digits, applyDigits],
  );

  const handleKeyDown = useCallback(
    (index: number, event: KeyboardEvent<HTMLInputElement>) => {
      if (disabled) {
        return;
      }
      if (event.key === 'Backspace') {
        event.preventDefault();
        const next = [...digits];
        if (next[index]) {
          next[index] = '';
          setDigits(next);
        } else if (index > 0) {
          next[index - 1] = '';
          setDigits(next);
          focusSlot(index - 1);
        }
      } else if (event.key === 'ArrowLeft' && index > 0) {
        event.preventDefault();
        focusSlot(index - 1);
      } else if (event.key === 'ArrowRight' && index < 5) {
        event.preventDefault();
        focusSlot(index + 1);
      }
    },
    [disabled, digits, focusSlot],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLInputElement>) => {
      if (disabled) {
        return;
      }
      const text = event.clipboardData.getData('text');
      const cleaned = text.replace(/\D/g, '').slice(0, 6);
      if (!cleaned) {
        return;
      }
      event.preventDefault();
      const next = ['', '', '', '', '', ''];
      for (let i = 0; i < cleaned.length; i += 1) {
        next[i] = cleaned[i] ?? '';
      }
      applyDigits(next, Math.min(5, cleaned.length));
    },
    [disabled, applyDigits],
  );

  return (
    <fieldset
      className={shaking ? 'code-grid code-grid-shake' : 'code-grid'}
      aria-label="Six-digit pairing code"
      disabled={disabled}
    >
      {DIGIT_SLOTS.map((slot) => (
        <input
          key={slot}
          ref={(el) => {
            inputsRef.current[slot] = el;
          }}
          type="text"
          name={`pair_tile_${slot}`}
          inputMode="numeric"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="done"
          data-1p-ignore="true"
          data-lpignore="true"
          data-bwignore="true"
          data-form-type="other"
          maxLength={6}
          className={hasError ? 'code-tile code-tile-error' : 'code-tile'}
          value={digits[slot] ?? ''}
          onChange={(event) => handleChange(slot, event.target.value)}
          onKeyDown={(event) => handleKeyDown(slot, event)}
          onPaste={handlePaste}
          aria-label={`Digit ${slot + 1} of 6`}
        />
      ))}
    </fieldset>
  );
}
