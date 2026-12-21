import { pageLabels } from '../lib/page-labels';
import { Activity as ActivityIcon, History, LogOut, Menu, Users, X, ShieldAlert, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FormNotice } from '../features/system-log/FormNotice';
import { accountService, ApiError, type AccountService, type Session, type User, type UserInput } from '../lib/account-service';
import { LoginPage } from '../features/auth/LoginPage';
import { UserManagement } from '../features/users/UserManagement';
import { UserDialog } from '../features/users/UserDialog';
import { useUserDirectory } from '../features/users/use-user-directory';
import { UserImportDialog } from '../features/user-import/UserImportDialog';
import { UserImportHistory } from '../features/user-import/UserImportHistory';
import { UserImportDetail } from '../features/user-import/UserImportDetail';
import { SystemLogPage } from '../features/system-log/SystemLogPage';
import { SyncManagementPage } from '../features/sync-management/SyncManagementPage';
import type { Batch } from '../features/user-import/user-import-types';
import { DashboardNavigation } from './DashboardNavigation';
import { readPreference, writePreference, clearPreferences, clearAllPreferences, record } from '../lib/ui-preferences';
import { startProactiveSessionLifecycle } from '../lib/proactive-session';
import { DashboardWorkspace } from './DashboardWorkspace';
import { SessionExpiredModal } from '../features/auth/SessionExpiredModal';

const SESSION_MARKER='cnc-dashboard-active-session-v1';
const SESSION_CHANGE='cnc-dashboard-session-change-v1';
function signalSessionChange() { try { localStorage.setItem(SESSION_CHANGE, `${Date.now()}-${Math.random()}`); } catch { /* Focus revalidation remains available. */ } }
function sessionMarker(value?:boolean) {
  let found=false;
  for(const storage of [()=>sessionStorage,()=>localStorage])try {
    const store=storage();
    if(value===true)store.setItem(SESSION_MARKER,'1'); else if(value===false)store.removeItem(SESSION_MARKER);
    found=store.getItem(SESSION_MARKER)==='1' || found;
  } catch { /* Storage may be unavailable; no secret is stored. */ }
  return found;
}

type SavedPage='live'|'dashboard'|'distribution'|'users'|'import-history'|'system-errors'|'sync-management';
export function allowedPage(value:unknown,role:string):SavedPage {
 if(value==='live'||value==='dashboard'||value==='distribution')return value;
 if(role==='admin'&&(value==='users'||value==='import-history'||value==='system-errors'||value==='sync-management'))return value;
 return 'live';
}
function message(error: unknown) { return error instanceof Error ? error.message : 'ไม่สามารถดำเนินการได้ โปรดลองอีกครั้ง'; }
export function App({ service = accountService }: { service?: AccountService }) {
  const [session, setSession] = useState<Session | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [expired, setExpired] = useState(false);
  const [verificationState, setVerificationState] = useState<'ready'|'checking'|'offline'|'denied'>('ready');
  const [workspaceEpoch,setWorkspaceEpoch]=useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loginErrorEmployeeId, setLoginErrorEmployeeId] = useState<string | null>(null);
  const [loginCooldown, setLoginCooldown] = useState<{ employeeId: string; until: number } | null>(null);
  const [dialog, setDialog] = useState<User | 'add' | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dashboardOpen, setDashboardOpen] = useState(true);
  const [page, setPage] = useState<SavedPage | 'import-detail'>('live');
  const [userSaveNotice, setUserSaveNotice] = useState<{ message: string }>();
  const userNoticeScope = useRef<object | null>(null);
  const dismissUserSaveNotice = useCallback(() => setUserSaveNotice(undefined), []);
  const [formLogView, setFormLogView] = useState<'forms' | 'pending-forms'>();
  const [importOpen, setImportOpen] = useState(false);
  const [resumeBatch, setResumeBatch] = useState<Batch | undefined>();
  const [batchId, setBatchId] = useState('');
  const sessionRef=useRef<Session|null>(null);
  const requiredCheck=useRef(false);
  const lastRequiredRecovery=useRef(-Infinity);
  const denied=useRef(false);
  const sessionCheck=useRef<{generation:number; promise:Promise<void>}|null>(null);
  const lastFocusCheck=useRef(-Infinity);
  const authGeneration=useRef(0);
  const loggingOut=useRef(false);
  const establishSession=useCallback((current:Session|null)=>{
    const previous=sessionRef.current;
    if(!current)clearAllPreferences();
    if(previous&&current&&(previous.user_id!==current.user_id || previous.role!==current.role))clearPreferences(previous.user_id);
    if(current && (!previous || previous.user_id!==current.user_id || previous.role!==current.role)) {
      authGeneration.current++;
      lastRequiredRecovery.current=-Infinity;denied.current=false;
      const saved=readPreference(current.user_id,'navigation',v=>record(v)?v:null,{} as Record<string,unknown>);
      const match=current.role==='admin' ? window.location.hash.match(/^#user-import(?:\/(\d+))?$/) : null;
      setPage(match ? (match[1]?'import-detail':'import-history') : allowedPage(saved.page,current.role));
      setFormLogView(undefined);
      setBatchId(match?.[1]??'');setDashboardOpen(typeof saved.open==='boolean'?saved.open:true);
      setDialog(null);setDialogError(null);setImportOpen(false);setResumeBatch(undefined);setMenuOpen(false);
    }
    if(current && !previous){requiredCheck.current=false;sessionMarker(true);setExpired(false);setVerificationState('ready');}
    sessionRef.current=current;setSession(current);
  },[]);
  const expireSession = useCallback(() => { if(!sessionRef.current || loggingOut.current)return;  clearPreferences(sessionRef.current.user_id); authGeneration.current++; service.invalidateSession?.(); requiredCheck.current=false; sessionRef.current=null; setDialog(null); setImportOpen(false); setResumeBatch(undefined); setBatchId(''); setMenuOpen(false); setSession(null); setPage('live'); if(window.location.hash)history.replaceState(null,'',window.location.pathname+window.location.search); setError(null); setExpired(true); signalSessionChange(); }, [service]);
  const verifySession=useCallback((reason:'background'|'required'|'cross-tab'|'retry'='background')=>{
    if(!sessionRef.current||loggingOut.current)return;
    if(reason==='background'&&denied.current)return;
    if(reason==='cross-tab'||reason==='retry')denied.current=false;
    const timing=service.getSessionTiming?.();
    const mustVerify=reason!=='background'||(timing!==null&&timing!==undefined&&timing.accessRemainingMs<=0);
    if(reason==='cross-tab'){
      authGeneration.current++;
      lastRequiredRecovery.current=-Infinity;
      setWorkspaceEpoch(previous=>previous+1);
      setDialog(null);setImportOpen(false);setResumeBatch(undefined);
    }else if(reason==='required'&&!requiredCheck.current){
      setWorkspaceEpoch(previous=>previous+1);
      setDialog(null);setImportOpen(false);setResumeBatch(undefined);
      // A protected endpoint may still reject after /me succeeds. Pause further
      // recovery until the user retries so remounting cannot trigger a request loop.
      if(performance.now()-lastRequiredRecovery.current<5_000){
        denied.current=true;requiredCheck.current=true;setVerificationState('denied');return;
      }
    }
    if((mustVerify&&!requiredCheck.current)||reason==='retry'||reason==='cross-tab'){
      requiredCheck.current=true;
      setVerificationState('checking');
    }
    const generation=authGeneration.current;
    const pending=sessionCheck.current;
    if(pending?.generation===generation)return;
    const promise=(async()=>{
      if(pending)await pending.promise;
      if(generation!==authGeneration.current||loggingOut.current||!sessionRef.current)return;
      try{
        const current=await service.currentSession();
        if(generation!==authGeneration.current||loggingOut.current)return;
        if(!current||!current.is_active){expireSession();return;}
        const previous=sessionRef.current;
        if(!previous||current.user_id!==previous.user_id||current.role!==previous.role)establishSession(current);
        else if(current.full_name!==previous.full_name||current.employee_id!==previous.employee_id){
          sessionRef.current=current;setSession(current);
        }
        if(denied.current)return;
        if(requiredCheck.current&&reason!=='cross-tab')lastRequiredRecovery.current=performance.now();
        requiredCheck.current=false;
        setVerificationState('ready');
      }catch{
        if(generation===authGeneration.current&&requiredCheck.current)setVerificationState('offline');
      }
    })().finally(()=>{if(sessionCheck.current?.promise===promise)sessionCheck.current=null;});
    sessionCheck.current={generation,promise};
  },[service,expireSession,establishSession]);
  const verifyExpiry=useCallback(()=>verifySession('required'),[verifySession]);
  useEffect(()=>{
    const onStorage=(event:StorageEvent)=>{if(event.key===SESSION_CHANGE)verifySession('cross-tab');};
    window.addEventListener('storage',onStorage);
    return ()=>window.removeEventListener('storage',onStorage);
  },[verifySession]);
  useEffect(() => {
    if (session?.role !== 'admin') return;
    const readRoute = () => { const match = window.location.hash.match(/^#user-import(?:\/(\d+))?$/); if (match || !window.location.hash) { const saved=readPreference(session.user_id,'navigation',v=>record(v)?v:null,{} as Record<string,unknown>); writePreference(session.user_id,'navigation',{page:match?'import-history':'live',open:typeof saved.open==='boolean'?saved.open:true}); if(match){setBatchId(match[1] ?? '');setPage(match[1] ? 'import-detail' : 'import-history');}else setPage('live'); } };
    if (/^#user-import(?:\/\d+)?$/.test(window.location.hash)) readRoute(); window.addEventListener('hashchange', readRoute); return () => window.removeEventListener('hashchange', readRoute);
  }, [session?.role, session?.user_id]);
  function goHistory(id?: string) { if(session)writePreference(session.user_id,'navigation',{page:'import-history',open:dashboardOpen}); const hash = id ? `#user-import/${encodeURIComponent(id)}` : '#user-import'; window.location.hash = hash; setBatchId(id ?? ''); setPage(id ? 'import-detail' : 'import-history'); setMenuOpen(false); }
  function goPage(next:Exclude<SavedPage,'import-history'>, logView?: 'forms' | 'pending-forms') {
    const dashboard = next === 'live' || next === 'dashboard' || next === 'distribution';
    if (session) writePreference(session.user_id, 'navigation', { page: next, open: dashboard || dashboardOpen });
    if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
    setFormLogView(logView);
    setPage(next);
    if (dashboard) setDashboardOpen(true);
    setMenuOpen(false);
  }
  useEffect(() => { let active = true; service.currentSession().then(value => { if (active) {if(!value && sessionMarker())setExpired(true); establishSession(value);} }).catch(() => { if (active) setError('ไม่สามารถตรวจสอบ session ได้ โปรดลองเข้าสู่ระบบ'); }).finally(() => { if (active) setInitializing(false); }); return () => { active = false; }; }, [service, establishSession]);
  const identity=session?JSON.stringify([session.user_id,session.role]):null;
  const canShowUserNotice = page === 'users' && session?.role === 'admin' && verificationState === 'ready';
  const rosterGeneration = authGeneration.current;
  const rosterUserId = session?.user_id;
  const { directory, snapshot } = useUserDirectory(service, {
    scope: session?.role === 'admin' && verificationState === 'ready' && !loggingOut.current
      ? JSON.stringify([rosterUserId, workspaceEpoch, rosterGeneration]) : null,
    active: canShowUserNotice,
    paused: busy || importOpen,
    authorized: () => rosterGeneration === authGeneration.current && sessionRef.current?.user_id === rosterUserId &&
      sessionRef.current?.role === 'admin' && !requiredCheck.current && !loggingOut.current,
    onExpired: verifyExpiry,
  });
  useLayoutEffect(() => {
    dismissUserSaveNotice();
    userNoticeScope.current = canShowUserNotice ? {} : null;
    return () => { userNoticeScope.current = null; };
  }, [canShowUserNotice, identity, workspaceEpoch, dismissUserSaveNotice]);
  useEffect(() => {
    if (!identity) return;
    const onFocus=()=>{
      if(document.visibilityState==='hidden'||performance.now()-lastFocusCheck.current<400)return;
      lastFocusCheck.current=performance.now();
      verifySession();
    };
    const timer=window.setInterval(()=>{if(document.visibilityState!=='hidden')verifySession();},60_000);
    window.addEventListener('focus',onFocus);
    document.addEventListener('visibilitychange',onFocus);
    return ()=>{window.clearInterval(timer);window.removeEventListener('focus',onFocus);document.removeEventListener('visibilitychange',onFocus);};
  },[identity,verifySession]);
  useEffect(() => {
    if (!identity) return;
    const generation=authGeneration.current;
    return startProactiveSessionLifecycle(service, current => {
      if(!sessionRef.current || generation!==authGeneration.current)return;
      if(current.user_id!==sessionRef.current.user_id || current.role!==sessionRef.current.role)void verifySession('required');
    }, () => {if(generation===authGeneration.current)expireSession();});
  }, [identity, workspaceEpoch, service, expireSession, verifySession]);
  async function login(id: string, password: string) {
    if (loginCooldown?.employeeId === id && Date.now() < loginCooldown.until) return;
    setBusy(true);
    setError(null);
    setLoginErrorEmployeeId(null);
    try {
      establishSession(await service.login(id, password));
      signalSessionChange();
      setLoginCooldown(null);
    } catch (e) {
      setError(message(e));
      setLoginErrorEmployeeId(id);
      if (e instanceof ApiError && e.status === 429 && e.code === 'LOGIN_COOLDOWN' && e.retryAfterSeconds)
        setLoginCooldown({ employeeId: id, until: Date.now() + e.retryAfterSeconds * 1000 });
    } finally { setBusy(false); }
  }
  async function logout() { loggingOut.current=true; directory.suspend(); setBusy(true); setError(null); try { await service.logout(); authGeneration.current++; sessionMarker(false); requiredCheck.current=false; if(session)clearPreferences(session.user_id); sessionRef.current=null; setSession(null); setImportOpen(false); setResumeBatch(undefined); setBatchId(''); setDialog(null); setMenuOpen(false); setPage('live'); if(window.location.hash)history.replaceState(null,'',window.location.pathname+window.location.search); signalSessionChange(); } catch (e) { setError(message(e)); } finally { loggingOut.current=false; setBusy(false); } }
  async function save(data: UserInput) {
    if (!dialog) return;
    const scope = userNoticeScope.current;
    const generation = authGeneration.current;
    dismissUserSaveNotice();
    directory.suspend();
    setBusy(true);
    setDialogError(null);
    try {
      if (dialog === 'add') await service.createUser(data);
      else await service.updateUser(dialog.user_id, data);
      setDialog(null);
      if (scope && scope === userNoticeScope.current && generation === authGeneration.current &&
          sessionRef.current?.role === 'admin' && !loggingOut.current && !requiredCheck.current) {
        setUserSaveNotice({ message: dialog === 'add' ? 'เพิ่มผู้ใช้สำเร็จ' : 'บันทึกข้อมูลผู้ใช้สำเร็จ' });
      }
      if (generation === authGeneration.current) directory.refreshAfterChange();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { verifyExpiry(); setDialogError('ไม่สามารถบันทึกได้ กรุณาตรวจสอบและลองอีกครั้ง'); }
      else setDialogError(message(e));
    } finally { setBusy(false); }
  }
  if (initializing) return <main className="center-state" role="status">กำลังตรวจสอบ session…</main>;
  if (!session) return <><div inert={expired || undefined}><LoginPage busy={busy} error={error} errorEmployeeId={loginErrorEmployeeId} retryUntil={loginCooldown?.until} retryEmployeeId={loginCooldown?.employeeId} onLogin={login} /></div>{expired && <SessionExpiredModal onContinue={()=>{sessionMarker(false);setExpired(false);requestAnimationFrame(()=>document.getElementById('employee-id')?.focus());}} />}</>;
  return <>{verificationState!=='ready' && <main className="center-state" role="status">{verificationState==='checking' ? 'กำลังตรวจสอบ session…' : <div><p>{verificationState==='denied'?'ไม่สามารถยืนยันสิทธิ์เข้าถึงข้อมูล กรุณาลองอีกครั้ง':'ไม่สามารถตรวจสอบ session ได้ กรุณาตรวจสอบการเชื่อมต่อ'}</p><button className="button primary" type="button" onClick={()=>verifySession('retry')}>ลองอีกครั้ง</button></div>}</main>}<div hidden={verificationState!=='ready'} inert={verificationState!=='ready' || undefined}><div className="app-shell">
    {menuOpen && <button type="button" className="menu-scrim" aria-label="ปิดเมนู" onClick={() => setMenuOpen(false)} />}
    <aside className={`sidebar ${menuOpen ? 'open' : ''}`} id="main-navigation"><div className="brand"><span className="brand-mark">CNC</span><span>CNC Inspection<br /><small>Trend Dashboard</small></span><button type="button" className="sidebar-close" aria-label="ปิดเมนู" onClick={() => setMenuOpen(false)}><X size={20} /></button></div><p className="sidebar-label">เมนูหลัก</p><nav aria-label="เมนูหลัก"><DashboardNavigation page={page} open={dashboardOpen} onToggle={()=>setDashboardOpen(value=>{const next=!value;writePreference(session.user_id,'navigation',{page:page==='import-detail'?'import-history':page,open:next});return next;})} onNavigate={goPage} />{session.role === 'admin' && <><button type="button" className={page==='users'?'nav-current':''} aria-current={page==='users'?'page':undefined} onClick={()=>goPage('users')}><Users size={18} aria-hidden="true" />{pageLabels.users}</button><button type="button" className={page.startsWith('import-')?'nav-current':''} aria-current={page.startsWith('import-')?'page':undefined} onClick={()=>goHistory()}><History size={18} aria-hidden="true" />{pageLabels['import-history']}</button><button type="button" className={page==='system-errors'?'nav-current':''} aria-current={page==='system-errors'?'page':undefined} onClick={()=>goPage('system-errors')}><ShieldAlert size={18} aria-hidden="true" />{pageLabels['system-errors']}</button><button type="button" className={page==='sync-management'?'nav-current':''} aria-current={page==='sync-management'?'page':undefined} onClick={()=>goPage('sync-management')}><RefreshCw size={18} aria-hidden="true" />{pageLabels['sync-management']}</button></>}</nav><div className="sidebar-footer"><ActivityIcon size={16} aria-hidden="true" /> CNC INSPECTION</div></aside>
    <div className="main-area"><header className="topbar"><button type="button" className="menu-button" aria-label={menuOpen ? 'ปิดเมนู' : 'เปิดเมนู'} aria-expanded={menuOpen} aria-controls="main-navigation" onClick={() => setMenuOpen(!menuOpen)}>{menuOpen ? <X size={20} /> : <Menu size={20} />}</button><span className="topbar-title">{pageLabels[page]}</span><div className="account"><span className="avatar" aria-hidden="true">{session.full_name.trim().charAt(0).toUpperCase()}</span><span className="account-name">{session.full_name}<small>{session.role === 'admin' ? 'Admin' : 'Viewer'}</small></span><button className="logout-button" aria-label="ออกจากระบบ" type="button" disabled={busy} onClick={logout}><LogOut size={17} aria-hidden="true" /><span>ออกจากระบบ</span></button></div></header>
      {error && <p className="error page-error" role="alert">{error}</p>}
      {verificationState==='ready'&&(session.role==='admin' && page==='sync-management' ? <SyncManagementPage key={session.user_id} onExpired={verifyExpiry}
        onOpenFormLog={pending => goPage('system-errors', pending ? 'pending-forms' : 'forms')}/> : session.role==='admin' && page==='system-errors' ? <SystemLogPage key={session.user_id + ':' + (formLogView ?? 'all')}
        onExpired={verifyExpiry} initialFilters={formLogView ? { category: 'forms', outcome: formLogView === 'pending-forms' ? 'unknown' : undefined } : undefined}/> : session.role==='admin' && page==='import-history' ? <UserImportHistory key={session.user_id} userId={session.user_id} onOpen={goHistory} onBack={()=>goPage('users')} onExpired={verifyExpiry}/> : session.role==='admin' && page==='import-detail' ? <UserImportDetail key={batchId} batchId={batchId} userId={session.user_id} onBack={()=>goHistory()} onContinue={batch=>{setResumeBatch(batch);setImportOpen(true);}} onExpired={verifyExpiry}/> : page==='users' && session.role==='admin' ? <UserManagement key={session.user_id} userId={session.user_id} users={snapshot.users} loading={snapshot.loading} error={snapshot.error} staleAt={snapshot.staleAt} saveNotice={canShowUserNotice ? userSaveNotice : undefined} onDismissSaveNotice={dismissUserSaveNotice} onRefresh={directory.refresh} onAdd={() => {setDialogError(null); setDialog('add');}} onEdit={user => {setDialogError(null); setDialog(user);}} onImport={()=>{setResumeBatch(undefined);setImportOpen(true);}} onHistory={()=>goHistory()} /> : null)}
      {verificationState==='ready'&&<DashboardWorkspace key={identity+':'+workspaceEpoch} page={page}
        userId={session.user_id} onSessionExpired={verifyExpiry} onOpenDetailed={()=>goPage('dashboard')}/>}
    </div>{dialog && <UserDialog key={dialog === 'add' ? 'add' : dialog.user_id} user={dialog === 'add' ? null : dialog} busy={busy} error={dialogError} onClose={() => setDialog(null)} onSave={save} />}{importOpen && session.role==='admin' && <UserImportDialog userId={session.user_id} initialBatch={resumeBatch} onCommitted={directory.refreshAfterChange} onClose={reported=>{if(!reported)directory.refreshOnResume();setImportOpen(false);}} onHistory={()=>{setImportOpen(false);goHistory();}} onExpired={verifyExpiry}/>}
  </div>{session.role === 'admin' && verificationState === 'ready' &&
    <FormNotice onOpenLog={() => goPage('system-errors', 'forms')} key={identity + ':' + workspaceEpoch} />}</div></>;
}
