import '@/tokens/tailwind.css';
import { Compass, Radio, Waves } from 'lucide-react';
import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  LayoutList, MotionProvider, PressScale, SharedElement, SpringPill, SpringPresence, useMotionReduced,
} from '@/ui/motion';
import {
  Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
  Command, CommandEmpty, CommandInput, CommandItem, CommandList,
  Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger,
  Switch, ToggleGroup, ToggleGroupItem,
} from '@/ui/primitives';

const notes = [
  { id: 'tide', label: 'Tide tables', icon: Waves, topic: 'Coast', text: 'A morning survey of the waterline at low tide.' },
  { id: 'atlas', label: 'Pocket atlas', icon: Compass, topic: 'Terrain', text: 'Contour sketches from a walk along the ridge.' },
  { id: 'relay', label: 'Relay log', icon: Radio, topic: 'Signal', text: 'Listening notes from the station on the hill.' },
];
type Note = (typeof notes)[number];
const orders = { Desk: notes, Title: notes.toSorted((a, b) => a.label.localeCompare(b.label)), Latest: notes.toReversed() };

function CommandLauncher({ onSelect }: { onSelect: (note: Note) => void }) {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger render={<Button variant="primary" />} data-testid="commands">Find a note</DialogTrigger>
    {/* Base owns the portal, focus and dismissal. The recipe is the actual popup host,
        not a second animated surface inside the dialog's default CSS entrance. */}
    <DialogContent initialFocus={input} className="animate-none p-4"
      render={<SpringPresence preset="command" present={open} initial />}>
      <DialogTitle>Find a note</DialogTitle>
      <DialogDescription>Choose a field note to send its cover to the reader.</DialogDescription>
      <Command items={notes} className="mt-3 p-0" onExecute={id => {
        const note = notes.find(entry => entry.id === id);
        if (note) { onSelect(note); setOpen(false); }
      }}>
        <CommandInput ref={input} aria-label="Filter notes" placeholder="Filter notes…" data-testid="query" />
        <CommandEmpty>No matching notes</CommandEmpty>
        <CommandList aria-label="Matching notes">
          {entry => <CommandItem key={entry.id} entry={entry} data-command-id={entry.id} />}
        </CommandList>
      </Command>
      <DialogClose render={<Button size="sm" className="mt-3" />}>Close</DialogClose>
    </DialogContent>
  </Dialog>;
}

function Cover({ note, large = false }: { note: Note; large?: boolean }) {
  const Icon = note.icon;
  // Only the decorative cover travels; never scale the text or duplicate a button.
  return <SharedElement layoutId={'recipe-cover-' + note.id} data-cover={note.id} aria-hidden
    className={'grid place-items-center rounded-lg bg-selection text-accent ' + (large ? 'h-24 w-full' : 'size-12')}>
    <Icon size={large ? 32 : 20} />
  </SharedElement>;
}

function RecipeFixture() {
  const [brief, setBrief] = useState(false);
  const [order, setOrder] = useState<keyof typeof orders>('Desk');
  const [selected, select] = useState<Note | null>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const reduced = useMotionReduced();

  return <main className="mx-auto grid max-w-4xl gap-6 px-4 py-6 sm:p-8">
    <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
      <div>
        <Badge tone="accent">Arc / 00 · Visual fixture</Badge>
        <h1 className="mt-2 text-2xl font-semibold">Field desk</h1>
        <p className="text-sm text-text-muted">Motion recipes with sample notes. No workspace is connected.</p>
      </div>
      <div className="grid justify-items-end gap-1">
        <label className="flex items-center gap-2 text-sm">Reduce motion
          <Switch ariaLabel="Reduce fixture motion" data-testid="reduce"
            defaultChecked={document.documentElement.dataset.flintReducedMotion === 'reduce'}
            onCheckedChange={checked => {
              if (checked) document.documentElement.dataset.flintReducedMotion = 'reduce';
              else delete document.documentElement.dataset.flintReducedMotion;
            }} />
        </label>
        <span data-testid="policy" className="text-xs text-text-muted">{reduced ? 'Static motion' : 'Spring motion'}</span>
      </div>
    </header>

    <section aria-label="Home" className="rounded-xl border border-border bg-sidebar p-4">
      <h2 className="text-lg font-semibold">Home</h2>
      <div className="my-3 flex flex-wrap gap-2">
        <CommandLauncher onSelect={select} />
        <PressScale type="button" data-testid="pin" aria-pressed={brief} onClick={() => setBrief(value => !value)}
          className="flint-focus rounded-lg" faceClassName="min-h-8 rounded-lg border border-control-edge bg-surface px-3 py-1 text-sm font-medium">
          Pin desk brief
        </PressScale>
      </div>
      <div className="min-h-8">
        <SpringPresence present={brief} preset="sidebarPeek" data-testid="brief"
          className="flex flex-wrap items-center gap-2 text-sm">
          <Badge tone="accent">Pinned</Badge>Three field notes are ready to read.
        </SpringPresence>
      </div>
    </section>

    <section aria-label="Note shelf">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Note shelf</h2>
        <ToggleGroup aria-label="Note order" value={[order]} onValueChange={([next]) => {
          if (next === 'Desk' || next === 'Title' || next === 'Latest') setOrder(next);
        }}>
          {Object.keys(orders).map(name => <ToggleGroupItem key={name} value={name} data-order={name}
            className="relative isolate aria-pressed:bg-transparent">
            {order === name && <SpringPill layoutId="recipe-order-pill" data-testid="pill" aria-hidden
              className="pointer-events-none absolute inset-0 rounded-md bg-selection" />}
            <span className="relative">{name}</span>
          </ToggleGroupItem>)}
        </ToggleGroup>
      </div>

      <div className="grid items-start gap-4 md:grid-cols-[3fr_2fr]">
        <LayoutList aria-label="Field notes" className="grid gap-2" items={orders[order]} getKey={note => note.id}
          renderItem={note => <Card variant="outlined" data-note={note.id} className="flex items-center gap-3 p-3">
            <div className="size-12 shrink-0 rounded-lg border border-border">
              {selected?.id !== note.id && <Cover note={note} />}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-xs text-text-muted">{note.topic}</p>
              <CardTitle>{note.label}</CardTitle>
            </div>
            <Button size="sm" ref={selected?.id === note.id ? selectedButton : undefined}
              aria-label={'Read ' + note.label} aria-controls="recipe-reader" aria-expanded={selected?.id === note.id}
              onClick={() => select(note)}>Read</Button>
          </Card>} />
        <aside id="recipe-reader" aria-label="Reader">
          <Card variant="outlined">
            <CardHeader>
              <CardDescription>Reader</CardDescription>
              <CardTitle data-testid="reader-title">{selected?.label ?? 'Choose a field note'}</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              {selected ? <>
                <Cover key={selected.id} note={selected} large />
                <p className="text-sm">{selected.text}</p>
                <Button className="justify-self-start" size="sm" onClick={() => {
                  selectedButton.current?.focus();
                  select(null);
                }}>Return cover</Button>
              </> : <p className="text-sm text-text-muted">Open a note from the shelf or the command window.</p>}
            </CardContent>
          </Card>
        </aside>
      </div>
    </section>
  </main>;
}

const root = createRoot(document.getElementById('recipe-root')!);
root.render(<MotionProvider features="max"><RecipeFixture /></MotionProvider>);
import.meta.hot?.dispose(() => root.unmount());
