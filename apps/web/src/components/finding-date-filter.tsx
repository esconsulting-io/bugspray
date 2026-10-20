import { useRef, useState, type FormEvent } from "react";
import { findingLookbackUnits, readFindingLookback, type FindingLookback } from "@shared/finding-lookback";
import { useNativePopover } from "../use-native-popover";
import { Button, Input, MenuChevron, MenuSelect } from "./ui";

export function FindingDateFilter({ value, onChange }: {
  value: FindingLookback | null;
  onChange: (value: FindingLookback | null) => void;
}) {
  const [quantity, setQuantity] = useState(String(value?.quantity ?? 1));
  const [unit, setUnit] = useState<FindingLookback["unit"]>(value?.unit ?? "week");
  const quantityRef = useRef<HTMLInputElement>(null);
  const { triggerProps, contentProps, menuRef } = useNativePopover({
    idPrefix: "finding-date-filter", width: 280, height: 154, align: "start", role: "dialog"
  });

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const lookback = readFindingLookback(String(Number(quantity)), unit);
    if (!lookback) return;
    onChange(lookback);
    menuRef.current?.hidePopover();
  }

  return (
    <div className="menu-select-root">
      <Button
        {...triggerProps}
        className="menu-select-trigger w-44"
        labelClassName="flex w-full items-center gap-2"
        aria-label="Filter by found date"
        data-testid="findings-date-filter"
      >
        <span>{value ? `Last ${value.quantity} ${value.unit}${value.quantity === 1 ? "" : "s"}` : "All dates"}</span>
        <MenuChevron className="ml-auto h-4 w-4 text-slate-400" />
      </Button>
      <div
        {...contentProps}
        aria-label="Filter by found date"
        // The inner menu uses viewport coordinates, so its popover host must not transform.
        className="menu-select-popover !transform-none fixed m-0 w-[280px] rounded-md border border-slate-200 bg-white p-3 shadow-xl"
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.currentTarget.querySelector('[role="listbox"]')) {
            event.preventDefault();
            menuRef.current?.hidePopover();
          }
        }}
        onToggle={(event) => {
          if (!event.currentTarget.matches(":popover-open")) return;
          setQuantity(String(value?.quantity ?? 1));
          setUnit(value?.unit ?? "week");
          quantityRef.current?.focus();
        }}
      >
        <form className="space-y-3" onSubmit={apply}>
          <label htmlFor={`${contentProps.id}-quantity`} className="block text-sm font-medium text-slate-700">Found in the last</label>
          <div className="flex gap-2">
            <Input
              ref={quantityRef}
              id={`${contentProps.id}-quantity`}
              className="w-20"
              type="number"
              min="1"
              max={Number.MAX_SAFE_INTEGER}
              step="1"
              required
              aria-label="Lookback quantity"
              data-testid="findings-lookback-quantity"
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
            />
            <MenuSelect
              className="flex-1"
              value={unit}
              options={findingLookbackUnits.map((unit) => ({ value: unit, label: `${unit}${Number(quantity) === 1 ? "" : "s"}` }))}
              aria-label="Lookback unit"
              data-testid="findings-lookback-unit"
              portalContainer={() => menuRef.current}
              onValueChange={(unit) => setUnit(unit as FindingLookback["unit"])}
            />
          </div>
          <div className="flex items-center justify-between">
            <Button variant="ghost" onClick={() => {
              onChange(null);
              menuRef.current?.hidePopover();
            }}>All dates</Button>
            <Button type="submit">Apply</Button>
          </div>
        </form>
      </div>
    </div>
  );
}
