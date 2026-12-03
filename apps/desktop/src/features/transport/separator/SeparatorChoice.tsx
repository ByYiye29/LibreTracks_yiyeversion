import { useTranslation } from "react-i18next";

import type { SeparatorChoiceGroup, SeparatorChoiceItem } from "./separatorClient";
import { levelKey, suggestedChecks } from "./separatorFlow";

type Props = {
  groups: SeparatorChoiceGroup[];
  checks: Record<string, boolean>;
  onChange: (checks: Record<string, boolean>) => void;
};

/**
 * Las pistas que se pueden pedir tras analizar la canción, por grupos (voces,
 * batería, percusión, metales…): cada grupo completo en una pista, por piezas o
 * las dos cosas. Cada casilla dice cuánto suena eso en la canción; vienen
 * marcadas las que suenan y suelen usarse.
 */
export function SeparatorChoice({ groups, checks, onChange }: Props) {
  const { t } = useTranslation();
  const toggle = (key: string, value: boolean) => onChange({ ...checks, [key]: value });

  return (
    <div className="lt-separator-choice">
      <p className="lt-render-hint">{t("transport.separator.choice.intro")}</p>
      <div className="lt-render-track-tools">
        <button type="button" className="lt-secondary-button" onClick={() => onChange(suggestedChecks(groups))}>
          {t("transport.separator.choice.suggested")}
        </button>
        <button
          type="button"
          className="lt-secondary-button"
          onClick={() => onChange(Object.fromEntries(Object.keys(checks).map((key) => [key, false])))}
        >
          {t("transport.separator.choice.none")}
        </button>
      </div>
      {groups.map((group) => (
        <div key={group.key} className="lt-separator-choice-group" role="group" aria-label={group.label}>
          <div className="lt-separator-choice-head">
            <strong>{group.label}</strong>
            <span className={`lt-separator-level is-${levelKey(group.level)}`}>
              {t(`transport.separator.levels.${levelKey(group.level)}`)}
            </span>
          </div>
          {group.whole ? (
            <ChoiceCheck item={group.whole} whole checked={Boolean(checks[group.whole.key])} onToggle={toggle} />
          ) : null}
          {group.items.length ? (
            <div className="lt-separator-choice-items">
              {group.items.map((item) => (
                <ChoiceCheck key={item.key} item={item} checked={Boolean(checks[item.key])} onToggle={toggle} />
              ))}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function ChoiceCheck({
  item,
  checked,
  onToggle,
  whole = false,
}: {
  item: SeparatorChoiceItem;
  checked: boolean;
  onToggle: (key: string, value: boolean) => void;
  whole?: boolean;
}) {
  const { t } = useTranslation();
  const level = levelKey(item.level);
  return (
    <label className={`lt-separator-choice-item is-${level}${whole ? " is-whole" : ""}`} title={item.hint || undefined}>
      <input type="checkbox" checked={checked} onChange={(event) => onToggle(item.key, event.target.checked)} />
      <span>
        {item.label}
        {whole && item.kind === "combined" ? ` ${t("transport.separator.choice.wholeSuffix")}` : ""}
      </span>
      <small>{t(`transport.separator.levels.${level}`)}</small>
    </label>
  );
}
