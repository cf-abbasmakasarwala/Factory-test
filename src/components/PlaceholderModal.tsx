import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { PlaceholderDef } from '../template';

interface PlaceholderModalProps {
  placeholders: PlaceholderDef[];
  trigger: HTMLElement | null;
  onSubmit: (values: Map<string, string>) => void;
  onClose: () => void;
}

/**
 * Accessible modal dialog prompting for template placeholder values.
 */
export function PlaceholderModal({ placeholders, trigger, onSubmit, onClose }: PlaceholderModalProps) {
  const titleId = useId();
  const baseId = useId();
  const firstInputRef = useRef<HTMLInputElement>(null);

  const [values, setValues] = useState<Map<string, string>>(() => {
    const initial = new Map<string, string>();
    for (const placeholder of placeholders) {
      initial.set(placeholder.name, placeholder.defaultValue ?? '');
    }
    return initial;
  });

  useEffect(() => {
    firstInputRef.current?.focus();
    return () => {
      if (trigger && trigger.isConnected) trigger.focus();
    };
  }, [trigger]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handleChange = (name: string, nextValue: string): void => {
    setValues((current) => {
      const updated = new Map(current);
      updated.set(name, nextValue);
      return updated;
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    onSubmit(new Map(values));
  };

  return (
    <div className="popup-backdrop">
      <div
        className="confirm-popup placeholder-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <h2 id={titleId}>Fill template placeholders</h2>
        <form className="placeholder-form" onSubmit={handleSubmit}>
          {placeholders.map((placeholder, index) => {
            const inputId = `${baseId}-${index}`;
            return (
              <div className="form-field" key={placeholder.name}>
                <label className="field-label" htmlFor={inputId}>
                  {placeholder.name}
                </label>
                <input
                  ref={index === 0 ? firstInputRef : undefined}
                  id={inputId}
                  type="text"
                  value={values.get(placeholder.name) ?? ''}
                  onChange={(event) => handleChange(placeholder.name, event.target.value)}
                />
              </div>
            );
          })}
          <div className="confirm-actions">
            <button type="submit" className="btn btn-primary">
              Insert
            </button>
            <button type="button" className="btn btn-text" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
