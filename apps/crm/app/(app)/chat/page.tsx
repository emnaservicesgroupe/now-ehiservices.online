"use client";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ArrowLeft, FileText, MessageSquarePlus, Paperclip, Search, Send, Smile, Trash2, Users, UserPlus } from "lucide-react";
import { Alert, Button, Card, EmptyState, Field, Input, Select, Skeleton } from "@globe-bridge/ui";
import { api, apiBlob, apiUploadBinary } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n-context";
import { errorMessage } from "@/lib/errors";
import { chatChanged, EMOJI, type ChatConversation, type ChatHit, type ChatMessage, type ChatPerson } from "@/lib/chat";

/**
 * Internal chat. Only the members of a conversation can read it: the server (and the database) decide that, not this page.
 * Messages refresh every few seconds; opening a conversation marks it read.
 */
export default function ChatPage() {
  const { t, f, date } = useI18n();
  const { can, state } = useAuth();
  const meId = state.status === "authed" ? state.me.id : "";
  const uid = useId();
  const [convs, setConvs] = useState<ChatConversation[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [newKind, setNewKind] = useState<"direct" | "group">("direct");
  const [newPerson, setNewPerson] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newMembers, setNewMembers] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<ChatHit[] | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [addPerson, setAddPerson] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const canGroup = can("chat:group");
  const active = convs?.find((c) => c.id === activeId) ?? null;

  const loadConvs = useCallback(async () => {
    try { setConvs((await api<{ items: ChatConversation[] }>("/api/v1/chat/conversations")).items); }
    catch (e) { setError(errorMessage(t, e)); setConvs((c) => c ?? []); }
  }, [t]);
  const loadMessages = useCallback(async (id: string, markRead: boolean) => {
    try {
      const r = await api<{ items: ChatMessage[]; hasMore: boolean }>(`/api/v1/chat/conversations/${id}/messages?limit=50`);
      setMessages(r.items); setHasMore(r.hasMore);
      if (markRead) { await api(`/api/v1/chat/conversations/${id}/read`, { method: "POST", body: {} }); chatChanged(); }
    } catch (e) { setError(errorMessage(t, e)); }
  }, [t]);

  useEffect(() => { void loadConvs(); api<{ items: ChatPerson[] }>("/api/v1/chat/people").then((r) => setPeople(r.items)).catch(() => undefined); }, [loadConvs]);
  useEffect(() => {
    const timer = window.setInterval(() => { void loadConvs(); if (activeId) void loadMessages(activeId, document.visibilityState === "visible"); }, 5000);
    return () => window.clearInterval(timer);
  }, [activeId, loadConvs, loadMessages]);
  useEffect(() => { if (stick.current) endRef.current?.scrollIntoView({ block: "end" }); }, [messages]);

  function open(id: string) {
    setActiveId(id); setMessages([]); setMembersOpen(false); setEmojiOpen(false); setHits(null); stick.current = true;
    void loadMessages(id, true).then(() => loadConvs());
  }
  async function loadOlder() {
    if (!activeId || messages.length === 0) return;
    stick.current = false;
    try {
      const r = await api<{ items: ChatMessage[]; hasMore: boolean }>(`/api/v1/chat/conversations/${activeId}/messages?limit=50&before=${messages[0]!.seq}`);
      setMessages((m) => [...r.items, ...m]); setHasMore(r.hasMore);
    } catch (e) { setError(errorMessage(t, e)); }
  }
  async function send(e?: FormEvent) {
    e?.preventDefault();
    if (!activeId || !text.trim() || busy) return;
    setBusy(true); setError(null);
    try {
      const m = await api<ChatMessage>(`/api/v1/chat/conversations/${activeId}/messages`, { method: "POST", body: { body: text } });
      setText(""); setEmojiOpen(false); stick.current = true; setMessages((x) => [...x, m]); chatChanged(); void loadConvs();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } };
  async function attach(file: File | undefined) {
    if (!file || !activeId) return;
    setBusy(true); setError(null);
    try {
      const m = await apiUploadBinary<ChatMessage>(`/api/v1/chat/conversations/${activeId}/attachments?name=${encodeURIComponent(file.name)}${text.trim() ? `&caption=${encodeURIComponent(text.trim())}` : ""}`, file);
      setText(""); stick.current = true; setMessages((x) => [...x, m]); void loadConvs();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); if (fileRef.current) fileRef.current.value = ""; }
  }
  async function download(m: ChatMessage) {
    if (!m.attachment) return;
    try {
      const { blob } = await apiBlob(`/api/v1/chat/attachments/${m.attachment.id}`);
      const href = URL.createObjectURL(blob);
      window.open(href, "_blank", "noopener,noreferrer");
      window.setTimeout(() => URL.revokeObjectURL(href), 60_000);
    } catch (err) { setError(errorMessage(t, err)); }
  }
  async function remove(m: ChatMessage) {
    try { await api(`/api/v1/chat/messages/${m.id}/delete`, { method: "POST", body: {} }); if (activeId) await loadMessages(activeId, false); await loadConvs(); }
    catch (err) { setError(errorMessage(t, err)); }
  }
  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await api<{ id: string }>("/api/v1/chat/conversations", { method: "POST", body: newKind === "direct" ? { kind: "direct", userId: newPerson } : { kind: "group", title: newTitle, memberIds: newMembers } });
      setNewOpen(false); setNewPerson(""); setNewTitle(""); setNewMembers([]); await loadConvs(); open(r.id);
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  }
  async function member(userId: string, add: boolean) {
    if (!activeId) return;
    try {
      await api(`/api/v1/chat/conversations/${activeId}/members${add ? "" : "/remove"}`, { method: "POST", body: { userId } });
      setAddPerson(""); await loadConvs();
      if (!add && userId === meId) { setActiveId(null); setMembersOpen(false); }   // I left: the conversation is gone from my list
    } catch (err) { setError(errorMessage(t, err)); }
  }
  async function find(e: FormEvent) {
    e.preventDefault();
    if (q.trim().length < 2) { setHits(null); return; }
    try { setHits((await api<{ items: ChatHit[] }>(`/api/v1/chat/search?q=${encodeURIComponent(q.trim())}`)).items); }
    catch (err) { setError(errorMessage(t, err)); }
  }

  const iAmAdmin = !!active && active.members.some((m) => m.id === meId && m.role === "admin");
  const free = people.filter((p) => !active?.members.some((m) => m.id === p.id));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold text-navy-900">{t.chat.title}</h1><p className="mt-1 text-sm text-slate-600">{t.chat.subtitle}</p></div>
        <Button onClick={() => setNewOpen(!newOpen)} aria-expanded={newOpen} data-testid="chat-new"><MessageSquarePlus className="size-4" aria-hidden />{t.chat.newChat}</Button>
      </div>
      {error && <Alert tone="danger">{error}</Alert>}

      {newOpen && (
        <Card className="space-y-3 p-4" data-testid="chat-new-form">
          <div role="group" aria-label={t.chat.newChat} className="flex flex-wrap gap-2">
            <Button type="button" variant={newKind === "direct" ? "primary" : "secondary"} aria-pressed={newKind === "direct"} onClick={() => setNewKind("direct")}>{t.chat.newDirect}</Button>
            {canGroup && <Button type="button" variant={newKind === "group" ? "primary" : "secondary"} aria-pressed={newKind === "group"} onClick={() => setNewKind("group")}>{t.chat.newGroup}</Button>}
          </div>
          <form onSubmit={create} className="grid gap-3 sm:grid-cols-2">
            {newKind === "direct" ? (
              <Field label={t.chat.person} htmlFor={`${uid}-p`}>
                <Select id={`${uid}-p`} value={newPerson} onChange={(e) => setNewPerson(e.target.value)} required>
                  <option value="">{t.chat.choosePerson}</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </Select>
              </Field>
            ) : (
              <>
                <Field label={t.chat.groupName} htmlFor={`${uid}-t`}><Input id={`${uid}-t`} value={newTitle} onChange={(e) => setNewTitle(e.target.value)} maxLength={80} required /></Field>
                <fieldset className="sm:col-span-2">
                  <legend className="text-sm font-medium text-slate-800">{t.chat.members}</legend>
                  <div className="mt-1 flex flex-wrap gap-3">
                    {people.map((p) => (
                      <label key={p.id} className="inline-flex min-h-11 items-center gap-2 text-sm">
                        <input type="checkbox" checked={newMembers.includes(p.id)} onChange={(e) => setNewMembers((m) => e.target.checked ? [...m, p.id] : m.filter((x) => x !== p.id))} />{p.name}
                      </label>
                    ))}
                  </div>
                </fieldset>
              </>
            )}
            <div className="flex justify-end sm:col-span-2">
              <Button type="submit" loading={busy} disabled={newKind === "direct" ? !newPerson : newTitle.trim().length < 2 || newMembers.length < 1}>{newKind === "direct" ? t.chat.start : t.chat.createGroup}</Button>
            </div>
          </form>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-[20rem_1fr]">
        {/* conversation list and search: on a phone it hides while a conversation is open */}
        <Card className={`space-y-3 p-3 ${activeId ? "hidden lg:block" : ""}`}>
          <form role="search" onSubmit={find} className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
            <Input aria-label={t.chat.search} placeholder={t.chat.searchPh} value={q} onChange={(e) => { setQ(e.target.value); if (!e.target.value) setHits(null); }} className="ps-9" data-testid="chat-search" />
          </form>
          {hits ? (
            <div data-testid="chat-hits" aria-live="polite">
              {hits.length === 0 ? <p className="p-2 text-sm text-slate-700">{t.chat.noResults}</p> : (
                <ul className="divide-y divide-slate-100">
                  {hits.map((h) => (
                    <li key={h.id}><button type="button" className="block min-h-11 w-full px-2 py-2 text-start text-sm hover:bg-slate-50" onClick={() => open(h.conversationId)}>
                      <span className="font-medium text-navy-900"><bdi>{h.sender}</bdi></span> <span className="text-xs text-slate-600">{f(t.chat.inConv, { name: h.conversation })}</span>
                      <span className="block truncate text-slate-700" dir="auto">{h.text}</span>
                    </button></li>
                  ))}
                </ul>
              )}
            </div>
          ) : convs === null ? (
            <div className="space-y-2" role="status" aria-label={t.common.loading}>{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div>
          ) : convs.length === 0 ? (
            <EmptyState title={t.chat.none} body={t.chat.noneBody} />
          ) : (
            <ul className="divide-y divide-slate-100" data-testid="chat-list">
              {convs.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => open(c.id)} aria-current={c.id === activeId ? "true" : undefined} data-testid="chat-conv"
                    className={`flex min-h-14 w-full items-center gap-3 px-2 py-2 text-start hover:bg-slate-50 ${c.id === activeId ? "bg-slate-100" : ""}`}>
                    <span className="grid size-9 shrink-0 place-items-center rounded-full bg-navy-900 text-xs font-semibold text-white" aria-hidden>{c.kind === "group" ? <Users className="size-4" /> : [...c.title][0]?.toUpperCase()}</span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2"><span className="truncate text-sm font-medium text-navy-900"><bdi>{c.title}</bdi></span>
                        {c.unread > 0 && <span className="rounded-full bg-gold-500 px-2 py-0.5 text-xs font-semibold text-navy-950" aria-label={f(t.chat.unreadLabel, { n: String(c.unread) })}>{c.unread}</span>}</span>
                      <span className="block truncate text-xs text-slate-600" dir="auto">{c.last ? (c.last.deleted ? t.chat.deleted : `${c.last.mine ? `${t.chat.you}: ` : ""}${c.last.file ? "📎 " : ""}${c.last.text}`) : t.chat.noMessages}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {/* the open conversation */}
        <Card className={`flex min-h-[28rem] flex-col ${activeId ? "" : "hidden lg:flex"}`}>
          {!active ? (
            <div className="grid flex-1 place-items-center p-6 text-sm text-slate-600">{t.chat.pick}</div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 p-3">
                <div className="flex min-w-0 items-center gap-2">
                  <Button variant="ghost" size="sm" className="lg:hidden" onClick={() => setActiveId(null)}><ArrowLeft className="size-4 rtl:rotate-180" aria-hidden /><span className="sr-only">{t.chat.back}</span></Button>
                  <h2 className="truncate text-lg font-semibold text-navy-900" data-testid="chat-title"><bdi>{active.title}</bdi></h2>
                </div>
                {active.kind === "group" && <Button variant="secondary" size="sm" aria-expanded={membersOpen} onClick={() => setMembersOpen(!membersOpen)}><Users className="size-4" aria-hidden />{f(t.chat.membersN, { n: String(active.members.length) })}</Button>}
              </div>
              {membersOpen && active.kind === "group" && (
                <div className="space-y-2 border-b border-slate-100 p-3 text-sm" data-testid="chat-members">
                  <ul className="space-y-1">
                    {active.members.map((m) => (
                      <li key={m.id} className="flex items-center justify-between gap-2"><span><bdi>{m.name}</bdi>{m.role === "admin" && <span className="text-xs text-slate-600"> · {t.chat.admin}</span>}</span>
                        {(m.id === meId || iAmAdmin) && <Button size="sm" variant="ghost" onClick={() => void member(m.id, false)}>{m.id === meId ? t.chat.leave : t.chat.remove}<span className="sr-only">: {m.name}</span></Button>}</li>
                    ))}
                  </ul>
                  {iAmAdmin && free.length > 0 && (
                    <div className="flex flex-wrap items-end gap-2">
                      <Field label={t.chat.addMember} htmlFor={`${uid}-a`}>
                        <Select id={`${uid}-a`} value={addPerson} onChange={(e) => setAddPerson(e.target.value)}><option value="">{t.chat.choosePerson}</option>{free.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
                      </Field>
                      <Button size="sm" disabled={!addPerson} onClick={() => void member(addPerson, true)}><UserPlus className="size-4" aria-hidden />{t.chat.add}</Button>
                    </div>
                  )}
                </div>
              )}

              <div className="flex-1 space-y-2 overflow-y-auto p-3" style={{ maxHeight: "32rem" }} data-testid="chat-messages" aria-live="polite" aria-relevant="additions"
                onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
                {hasMore && <div className="text-center"><Button size="sm" variant="ghost" onClick={() => void loadOlder()}>{t.chat.older}</Button></div>}
                {messages.map((m) => (
                  <div key={m.id} className={`flex ${m.mine ? "justify-end" : "justify-start"}`} data-testid="chat-message">
                    <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${m.mine ? "bg-navy-900 text-white" : "bg-slate-100 text-slate-900"}`}>
                      {!m.mine && active.kind === "group" && <p className="text-xs font-semibold text-gold-700"><bdi>{m.senderName}</bdi></p>}
                      {m.deleted ? <p className="italic opacity-80">{t.chat.deleted}</p> : (
                        <>
                          {m.body && <p className="whitespace-pre-wrap break-words" dir="auto">{m.body}</p>}
                          {m.attachment && (
                            <button type="button" onClick={() => void download(m)} className={`mt-1 inline-flex min-h-9 items-center gap-2 rounded-lg border px-2 text-xs font-medium ${m.mine ? "border-white/40 hover:bg-white/10" : "border-slate-300 hover:bg-white"}`}>
                              <FileText className="size-4" aria-hidden /><bdi>{m.attachment.name}</bdi><span className="sr-only">: {t.chat.open}</span>
                            </button>
                          )}
                        </>
                      )}
                      <p className={`mt-1 flex items-center justify-end gap-2 text-[11px] ${m.mine ? "text-navy-100" : "text-slate-600"}`}>
                        <span>{date(m.createdAt)}</span>
                        {m.mine && !m.deleted && <span data-testid="chat-seen">{m.others > 0 && m.seenBy !== null && m.seenBy >= m.others ? t.chat.seen : m.seenBy ? f(t.chat.seenBy, { n: String(m.seenBy) }) : t.chat.sent}</span>}
                        {m.mine && !m.deleted && <button type="button" onClick={() => void remove(m)} className="rounded p-1 hover:bg-white/10" aria-label={t.chat.delete}><Trash2 className="size-3.5" aria-hidden /></button>}
                      </p>
                    </div>
                  </div>
                ))}
                <div ref={endRef} />
              </div>

              <form onSubmit={send} className="space-y-2 border-t border-slate-100 p-3">
                {emojiOpen && (
                  <div className="flex flex-wrap gap-1" role="group" aria-label={t.chat.emoji}>
                    {EMOJI.map((e) => <button key={e} type="button" className="grid size-10 place-items-center rounded-lg text-xl hover:bg-slate-100" onClick={() => setText((x) => x + e)} aria-label={e}>{e}</button>)}
                  </div>
                )}
                <div className="flex items-end gap-2">
                  <label className="sr-only" htmlFor={`${uid}-m`}>{t.chat.placeholder}</label>
                  <textarea id={`${uid}-m`} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} rows={2} maxLength={4000} placeholder={t.chat.placeholder} data-testid="chat-input"
                    className="block min-h-11 flex-1 resize-none rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-navy-900" />
                  <div className="flex gap-1">
                    <Button type="button" variant="ghost" size="sm" aria-expanded={emojiOpen} onClick={() => setEmojiOpen(!emojiOpen)}><Smile className="size-5" aria-hidden /><span className="sr-only">{t.chat.emoji}</span></Button>
                    <input ref={fileRef} type="file" accept="application/pdf,image/jpeg,image/png" className="sr-only" id={`${uid}-f`} aria-label={t.chat.attach} data-testid="chat-file" onChange={(e) => void attach(e.target.files?.[0])} />
                    <Button type="button" variant="ghost" size="sm" onClick={() => fileRef.current?.click()} title={t.chat.attachNote}><Paperclip className="size-5" aria-hidden /><span className="sr-only">{t.chat.attach}</span></Button>
                    <Button type="submit" loading={busy} disabled={!text.trim()} data-testid="chat-send"><Send className="size-4 rtl:rotate-180" aria-hidden />{t.chat.send}</Button>
                  </div>
                </div>
              </form>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
