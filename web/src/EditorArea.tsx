import { useState, useRef, useEffect, useCallback } from 'react';
import Editor, { type OnMount, type OnChange, type Monaco } from '@monaco-editor/react';
import { useWebSocket } from './hooks/useWebSocket';
import { CRDTEngine } from './core/engine';
import {
  applyMonacoChanges,
  applyRemoteSyncMessage,
  coalescePendingOps,
  isDocumentMutationMessage,
  shouldIgnoreRemoteMessage,
  type PendingSyncOp,
} from './core/syncOps';
import { useRoom } from './context/RoomContext';
import type { SyncMessage } from './types/crdt';

type MonacoEditor = Parameters<OnMount>[0];
type MonacoTextModel = NonNullable<ReturnType<MonacoEditor['getModel']>>;
type MonacoDecorations = ReturnType<MonacoEditor['createDecorationsCollection']>;
type MonacoContentChangedEvent = Parameters<OnChange>[1];
type MonacoCursorChangedEvent = Parameters<Parameters<MonacoEditor['onDidChangeCursorPosition']>[0]>[0];

const generateId = () => crypto.randomUUID();


const getMonacoLanguage = (id: number) => {
  switch (id) {
    case 71: return "javascript";
    case 70: return "python";
    case 60: return "go";
    case 62: return "java";
    case 54: return "cpp";
    case 50: return "c";
    default: return "javascript";
  }
};
export function EditorArea() {
  const { roomId, displayName, leaveRoom } = useRoom();
  const pendingOpsRef = useRef<PendingSyncOp[]>([]);
  const pendingRemoteOpsRef = useRef<SyncMessage[]>([]);
  const flushTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [siteId] = useState(generateId());
  const engineRef = useRef<CRDTEngine | null>(null);
  const monacoRef = useRef<MonacoEditor | null>(null);
  const monacoApiRef = useRef<Monaco | null>(null);
  const isRemoteUpdate = useRef(false);
  const remoteCursorsRef = useRef<{ [key: string]: MonacoDecorations }>({});

  const [terminalOutput, setTerminalOutput] = useState<string>("");
  const [isExecuting, setIsExecuting] = useState<boolean>(false);
  const [languageId,setLanguageId]=useState<number>(71);

  const [isTerminalOpen,setIsTerminalOpen]=useState<boolean>(true);
  const [cooldown, setCooldown] = useState<number>(0);
  const cooldownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [copied, setCopied] = useState(false);
  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(roomId || '');
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy text: ', err);
    }
  };
  const [activeUsers,setActiveUsers]=useState<{[key:string]:{name:string}}>({});

  const assertCRDTInvariant = useCallback((engine: CRDTEngine, model: MonacoTextModel | null, context: string) => {
    if (!import.meta.env.DEV || !model) return;
    const crdtText = engine.toString();
    const editorText = model.getValue();
    if (crdtText !== editorText) {
      console.error(`[CRDT Invariant Violation] (${context})`, {
        crdtLength: crdtText.length,
        editorLength: editorText.length,
        crdtText,
        editorText,
      });
    }
  }, []);

  const applyRemoteEditsToModel = useCallback((engine: CRDTEngine, editor: MonacoEditor, remoteOperation: SyncMessage) => {
    const model = editor.getModel();
    if (!model) return;

    const edits = applyRemoteSyncMessage(engine, remoteOperation, siteId);
    if (edits.length === 0) return;

    isRemoteUpdate.current = true;
    try {
      for (const edit of edits) {
        if (edit.kind === 'insert') {
          const pos = model.getPositionAt(edit.index);
          model.applyEdits([{
            range: {
              startLineNumber: pos.lineNumber,
              startColumn: pos.column,
              endLineNumber: pos.lineNumber,
              endColumn: pos.column,
            },
            text: edit.text,
            forceMoveMarkers: true,
          }], false);
        } else {
          const startPos = model.getPositionAt(edit.index);
          const endPos = model.getPositionAt(edit.index + 1);
          model.applyEdits([{
            range: {
              startLineNumber: startPos.lineNumber,
              startColumn: startPos.column,
              endLineNumber: endPos.lineNumber,
              endColumn: endPos.column,
            },
            text: '',
          }], false);
        }
      }
    } finally {
      isRemoteUpdate.current = false;
    }

    assertCRDTInvariant(engine, model, `remote:${remoteOperation.type}`);
  }, [siteId, assertCRDTInvariant]);

  const drainPendingRemoteOps = useCallback((engine: CRDTEngine, editor: MonacoEditor) => {
    if (pendingRemoteOpsRef.current.length === 0) return;
    const queued = pendingRemoteOpsRef.current;
    pendingRemoteOpsRef.current = [];
    for (const op of queued) {
      applyRemoteEditsToModel(engine, editor, op);
    }
  }, [applyRemoteEditsToModel]);

  const syncModelToEngine = useCallback((engine: CRDTEngine, editor: MonacoEditor) => {
    const model = editor.getModel();
    if (!model) return;

    const lfEOL = monacoApiRef.current?.editor.EndOfLineSequence.LF ?? 0;
    const text = engine.toString();
    isRemoteUpdate.current = true;
    try {
      if (model.getValue() !== text) {
        editor.setValue(text);
      }
      model.setEOL(lfEOL);
    } finally {
      isRemoteUpdate.current = false;
    }

    drainPendingRemoteOps(engine, editor);
    assertCRDTInvariant(engine, model, 'init');
  }, [drainPendingRemoteOps, assertCRDTInvariant]);

  const handleRemoteMessage = useCallback((remoteOperation: SyncMessage) => {
    if (!remoteOperation) return;
    if (shouldIgnoreRemoteMessage(remoteOperation, siteId)) return;

    if(remoteOperation.type==='presence_state' && remoteOperation.activeUsers){
      const newUsersObj:{[key:string]:{name:string}}={};
      Object.entries(remoteOperation.activeUsers).forEach(([id,name])=>{
        if(id!==siteId){
          newUsersObj[id]={name:name as string};
        }
      });
      setActiveUsers(newUsersObj);
      return;
    }

    if(remoteOperation.type==='terminal_output'){
      setIsExecuting(false);
      setTerminalOutput(remoteOperation.output ||"Execution finished.");
      return;
    }

    if(!engineRef.current || !monacoRef.current) {
      if (isDocumentMutationMessage(remoteOperation)) {
        pendingRemoteOpsRef.current.push(remoteOperation);
      }
      return;
    }

    if(remoteOperation.type==='cursor'){
      const {lineNumber,column,senderId,displayName:senderName}=remoteOperation;
      if(!lineNumber || !column || !senderId) return ;
      const editor = monacoRef.current;
      let hash=0;
      for(let i=0;i<senderId.length;i++){
        hash=senderId.charCodeAt(i)+((hash<<5)-hash);
      }
      const colorIndex=Math.abs(hash)%5;
      if (!remoteCursorsRef.current[senderId]){
        remoteCursorsRef.current[senderId]=editor.createDecorationsCollection([]);
      }
      remoteCursorsRef.current[senderId].set([{
        range:{startLineNumber:lineNumber,startColumn:column,endLineNumber:lineNumber,
        endColumn:column+1},
        options:{
          className:`remote-cursor-bar cursor-color-${colorIndex}`,
          after:{
            content:`${senderName}`,
            inlineClassName:`remote-cursor-name-flag flag-color-${colorIndex}`
          }
        }
      }]);
      return;
    }

    applyRemoteEditsToModel(engineRef.current, monacoRef.current, remoteOperation);
  }, [siteId, applyRemoteEditsToModel]);
  const { isConnected, initialDoc, broadcastOperation, broadcastBatchOperation, broadcastCursor, broadcastExecute } = useWebSocket(siteId, roomId!, displayName, handleRemoteMessage);


  useEffect(() => {
    return () => {
      if (cooldownTimerRef.current) clearInterval(cooldownTimerRef.current);
      if (flushTimeoutRef.current) clearTimeout(flushTimeoutRef.current);
    };
  }, []);
  useEffect(() => {
    if (!engineRef.current && initialDoc !== null) {
      console.log("Initializing CRDT Engine with server state...");
      const engine = new CRDTEngine(siteId, initialDoc);
      engineRef.current = engine;
      if (monacoRef.current) {
        syncModelToEngine(engine, monacoRef.current);
      }
    }
  }, [initialDoc, siteId, syncModelToEngine]);

  const flushBuffers = useCallback(() => {
    if (flushTimeoutRef.current) {
      clearTimeout(flushTimeoutRef.current);
      flushTimeoutRef.current = null;
    }

    if (pendingOpsRef.current.length === 0) return;

    const batches = coalescePendingOps(pendingOpsRef.current);
    pendingOpsRef.current = [];

    for (const batch of batches) {
      if (batch.type === 'insert' || batch.type === 'delete') {
        broadcastOperation(batch.type, batch.char);
      } else {
        broadcastBatchOperation(batch.type, batch.chars);
      }
    }
  }, [broadcastOperation, broadcastBatchOperation]);

  const handleEditorDidMount: OnMount = (editor, monaco) => {
    monacoRef.current = editor;
    monacoApiRef.current = monaco;
    const model = editor.getModel();
    const lfEOL = monaco.editor.EndOfLineSequence.LF;

    if (engineRef.current) {
      syncModelToEngine(engineRef.current, editor);
    } else if (model) {
      isRemoteUpdate.current = true;
      try {
        model.setEOL(lfEOL);
      } finally {
        isRemoteUpdate.current = false;
      }
    }

    editor.onDidChangeModelContent((event: MonacoContentChangedEvent) => {
      if (isRemoteUpdate.current || event.isFlush) return;

      const currentModel = editor.getModel();
      if (event.isEolChange) {
        if (currentModel && currentModel.getEOL() !== '\n') {
          isRemoteUpdate.current = true;
          try {
            currentModel.setEOL(lfEOL);
          } finally {
            isRemoteUpdate.current = false;
          }
        }
        return;
      }

      const engine = engineRef.current;
      if (!engine || !currentModel) return;

      const ops = applyMonacoChanges(engine, event.changes);
      if (ops.length > 0) {
        pendingOpsRef.current.push(...ops);
        if (!flushTimeoutRef.current) {
          flushTimeoutRef.current = setTimeout(flushBuffers, 50);
        }
      }

      assertCRDTInvariant(engine, currentModel, 'local');
    });

    editor.onDidChangeCursorPosition((e: MonacoCursorChangedEvent) => {
      if (!isRemoteUpdate.current) {
        broadcastCursor(e.position.lineNumber, e.position.column, displayName);
      }
    });
  };

  const handleRunCode = () => {
    if (cooldown > 0) return;
    setIsExecuting(true);
    setIsTerminalOpen(true);
    setTerminalOutput("Executing code in the cloud...");
    
    broadcastExecute(languageId);
    setCooldown(2);
    if (cooldownTimerRef.current) clearInterval(cooldownTimerRef.current);
    
    cooldownTimerRef.current = setInterval(() => {
      setCooldown((prev) => {
        if (prev <= 1) {
          clearInterval(cooldownTimerRef.current!);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
};
  return (
    <div className="editor-layout">
      
      <div className="editor-top-bar">
        <div className="top-bar-group">
          <span className="brand-title">SyncEngine</span>
          <div className="vertical-divider"></div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#888', fontSize: '13px' }}>
            <span>ID: {roomId?.substring(0, 8)}...</span>
            <button 
              onClick={handleCopyId}
              title="Copy full Room ID"
              style={{
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                padding: 0,
                display: 'flex',
                alignItems: 'center',
                color: copied ? '#4caf50' : '#888',
                transition: 'color 0.2s'
              }}
            >
              {copied ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12"></polyline>
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
              )}
            </button>
          </div>
          {copied && (
            <div className="toast-notification">
              Copied
            </div>
          )}
        </div>
        
        <div className="top-bar-group right">
          <div className="user-status-group" style={{ gap: '0' }}>
            
            {Object.entries(activeUsers).slice(0,4).map(([id, user], index) => {
              let hash = 0;
              for (let i = 0; i < id.length; i++) hash = id.charCodeAt(i) + ((hash << 5) - hash);
              const colors = ['#FF5F56', '#FFBD2E', '#27C93F', '#0070F3', '#F81CE5'];
              const color = colors[Math.abs(hash) % colors.length];

              return (
                <div 
                  key={id} title={user.name}
                  style={{
                    width: '28px', height: '28px', borderRadius: '50%', backgroundColor: color,
                    color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: '11px', fontWeight: 'bold', border: '2px solid #252526',
                    marginLeft: index === 0 ? '0' : '-8px', zIndex: 10 - index
                  }}
                >
                  {user.name.substring(0, 2).toUpperCase()}
                </div>
              );
            })}
            {Object.keys(activeUsers).length > 4 && (
              <div 
                title={`${Object.keys(activeUsers).length - 4} more users`}
                style={{
                  width: '28px', height: '28px', borderRadius: '50%', backgroundColor: '#333',
                  color: '#ccc', display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: '11px', fontWeight: 'bold', border: '2px solid #252526',
                  marginLeft: '-8px', zIndex: 5
                }}
              >
                +{Object.keys(activeUsers).length - 4}
              </div>
            )}
            <div 
              title={`${displayName} (You)`}
              style={{
                width: '28px', height: '28px', borderRadius: '50%', backgroundColor: '#555',
                color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: '11px', fontWeight: 'bold', border: '2px solid #252526',
                marginLeft: Object.keys(activeUsers).length > 0 ? '-8px' : '0', zIndex: 0
              }}
            >
              {displayName.substring(0, 2).toUpperCase()}
            </div>
            
            <div 
              title={isConnected ? 'Connected' : 'Disconnected'}
              style={{
                width: '10px', height: '10px', borderRadius: '50%', 
                backgroundColor: isConnected ? '#4caf50' : '#f44336', 
                marginLeft: '10px', border: '2px solid #252526'
              }}
            ></div>
          </div>

          <div className="vertical-divider"></div>
          
          <select 
            value={languageId} 
            onChange={(e) => setLanguageId(Number(e.target.value))}
            className="language-dropdown"
          >
            <option value={71}>JavaScript</option>
            <option value={70}>Python</option>
            <option value={60}>Go</option>
            <option value={62}>Java</option>
            <option value={54}>C++</option>
            <option value={50}>C</option>
          </select>

          <button 
            onClick={handleRunCode} 
            disabled={isExecuting || cooldown > 0}
            title={cooldown > 0 ? `Cooldown (${cooldown}s)` : "Run Code"}
            className="icon-btn"
            style={{ opacity: (isExecuting || cooldown > 0) ? 0.5 : 1 }}
          >
            {cooldown > 0 ? (
              <span style={{ color: '#89d185', fontSize: '13px', fontWeight: 'bold', fontFamily: "'Consolas', monospace", padding: '0 4px' }}>
                {cooldown}s
              </span>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#89d185" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polygon points="5 3 19 12 5 21 5 3"></polygon>
              </svg>
            )}
          </button>

          <div className="vertical-divider"></div>

          <button 
            onClick={leaveRoom}
            title="Leave Room"
            className="icon-btn"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#d4d4d4" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>
              <polyline points="16 17 21 12 16 7"></polyline>
              <line x1="21" y1="12" x2="9" y2="12"></line>
            </svg>
          </button>
        </div>
      </div>

      <div className="editor-wrapper">
        <Editor
          height="100%"
          language={getMonacoLanguage(languageId)}
          theme="vs-dark"
          options={{
            minimap: { enabled: false },
            fontSize: 15,
            fontFamily: "'Fira Code', 'Consolas', monospace",
            padding:{top:16},
            scrollBeyondLastLine:false,
          }}
          onMount={handleEditorDidMount}
        />
      </div>

      <div 
        className="terminal-container"
        style={{ height: isTerminalOpen ? '220px' : '36px' }} 
      >
        <div 
          onClick={() => setIsTerminalOpen(!isTerminalOpen)}
          className={`terminal-header ${isTerminalOpen ? 'open' : ''}`}
        >
          <svg 
            width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"
            className={`terminal-chevron ${isTerminalOpen ? 'open' : ''}`}
          >
            <path d="M6 4L10 8L6 12" stroke="#888888" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
          <span className="terminal-title">Terminal Output</span>
        </div>

        <div 
          className="terminal-body"
          style={{ opacity: isTerminalOpen ? 1 : 0 }} 
        >
          {terminalOutput || "Ready."}
        </div>
      </div>
    </div>
  );
}