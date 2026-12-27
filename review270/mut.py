import subprocess
D='services/elixir/gateway/lib/gateway/'
M=[('notice_turns.ex','          not Process.alive?(pid) ->\n            next(state)\n\n',''),
('notice_turns.ex','send(pid, {:notice_checked, nil, :unused})\n            next(state)','send(pid, {:notice_checked, nil, :unused})\n            Process.send_after(self(), :rested, @pause_ms)\n            %{state | resting: true}'),
('notice_turns.ex','if state.last == :answer, do: [:notice, :answer], else: [:answer, :notice]','[:answer, :notice]'),
('notice_turns.ex','if state.last == :answer, do: [:notice, :answer], else: [:answer, :notice]','[:notice, :answer]'),
('notice_turns.ex','@pause_ms 25','@pause_ms 0'),
('notice_turns.ex','defp next(%{check: nil, resting: false} = state)','defp next(%{resting: false} = state)'),
('notice_turns.ex','{:noreply, put_in(state.asked[pid], {session, channel})}','{:noreply, state}'),
('notice_turns.ex','&:queue.in(pid, &1)','&:queue.in_r(pid, &1)'),
('message_watch.ex','if(watch.answer, do: :answer, else: :notice)',':notice'),
('message_watch.ex','watch.channel != checked -> {:ok, [], wait(watch, @interval_ms)}\n',''),
('message_watch.ex','if watch.waiting, do: NoticeTurns.change(channel)',''),
('message_watch.ex','@interval_ms 500','@interval_ms 0'),
('message_watch.ex','%{new() | last: watch.last}','new()'),
('message_watch.ex','(failures + 1) * @interval_ms','@interval_ms'),
('message_watch.ex','result == {:error, 401} -> :revoked','false -> :revoked')]
bad=0
for f,a,b in M:
    p=D+f; s=open(p,encoding='utf-8').read()
    if s.count(a)!=1: print('BAD',s.count(a),a[:60],flush=True); bad=1; continue
    open(p,'w',encoding='utf-8').write(s.replace(a,b))
    try:
        r=subprocess.run(['mix','test','--max-failures','1','test/member/message_watch_test.exs'],cwd='services/elixir/gateway',capture_output=True,text=True,timeout=300); o=r.stdout+r.stderr
        k='COMPILE' if 'CompileError' in o or 'Compilation error' in o else 'caught' if r.returncode else 'SURVIVED'
        bad|=k!='caught'; print(k,f,a[:70].replace('\n',' '),flush=True)
    finally: open(p,'w',encoding='utf-8').write(s)
raise SystemExit(bad)
