import { useEffect, useRef, useState, useCallback } from 'react';
import type { SyncMessage, CRDTChar } from '../types/crdt.ts';
import { shouldIgnoreRemoteMessage } from '../core/syncOps.ts';

export function useWebSocket(localSiteId: string, roomId:string,displayName:string,onRemoteMessage:(msg:SyncMessage)=>void) {
  const ws = useRef<WebSocket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [initialDoc, setInitialDoc] = useState<CRDTChar[] |null>(null);
  const callbackRef=useRef(onRemoteMessage);
  useEffect(()=>{
    callbackRef.current=onRemoteMessage;
  },[onRemoteMessage]);
  useEffect(() => {
    const backendUrl = import.meta.env.VITE_WS_URL || 'ws://localhost:8080';
    let isDisposed = false;
    const socket = new WebSocket(`${backendUrl}/ws/${roomId}?siteId=${localSiteId}&name=${encodeURIComponent(displayName)}`);
    ws.current = socket;

    let heartbeatInterval: ReturnType<typeof setInterval> | undefined;

    socket.onopen = () => {
      if (isDisposed || ws.current !== socket) return;
      console.log('Connected to SyncEngine Hub');
      setIsConnected(true);

      heartbeatInterval = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          const heartbeat: SyncMessage = {
            type: 'heartbeat',
            senderId: localSiteId,
            displayName: displayName
          };
          socket.send(JSON.stringify(heartbeat));
        }
      }, 5000);
    };

    socket.onclose = () => {
      if (heartbeatInterval) clearInterval(heartbeatInterval);
      if (isDisposed || ws.current !== socket) return;
      console.log('Disconnected from SyncEngine Hub');
      setIsConnected(false);
    };

    socket.onmessage = (event) => {
      if (isDisposed || ws.current !== socket) return;
      const message: SyncMessage = JSON.parse(event.data);

      if (message.type === 'init') {
        setInitialDoc(message.fullDoc || []);
        return;
      }

      if (shouldIgnoreRemoteMessage(message, localSiteId)) return;

      callbackRef.current(message);
    };

    return () => {
      isDisposed = true;
      if (heartbeatInterval) clearInterval(heartbeatInterval);
      socket.close();
      if (ws.current === socket) {
        ws.current = null;
      }
    };
  }, [localSiteId,roomId,displayName]);

  const broadcastOperation = useCallback((type: 'insert' | 'delete', char: CRDTChar) => {
    if (ws.current && ws.current.readyState === WebSocket.OPEN) {
      const message: SyncMessage= { type, char,senderId:localSiteId };
      ws.current.send(JSON.stringify(message));
    }
  }, [localSiteId]);
  const broadcastBatchOperation = useCallback((type: 'insert_batch' | 'delete_batch', chars: CRDTChar[]) => {
    if (ws.current && ws.current.readyState === WebSocket.OPEN) {
      const message: SyncMessage = { type, chars, senderId: localSiteId };
      ws.current.send(JSON.stringify(message));
    }
  }, [localSiteId]);
  const broadcastCursor=useCallback((lineNumber:number, column:number,displayName:string)=>{
    if(ws.current && ws.current.readyState===WebSocket.OPEN){
      const message:SyncMessage={
        type:'cursor',
        senderId:localSiteId,
        lineNumber:lineNumber,
        column:column,
        displayName:displayName
      }
      ws.current.send(JSON.stringify(message));
    }
  },[localSiteId]);

  const broadcastExecute = useCallback((languageId: number) => {
    if (ws.current && ws.current.readyState === WebSocket.OPEN) {
      const message: SyncMessage = {
        type: 'execute',
        languageId: languageId,
        senderId: localSiteId
      };
      ws.current.send(JSON.stringify(message));
    }
  }, [localSiteId]);

  return {
    isConnected,
    initialDoc,
    broadcastOperation,
    broadcastBatchOperation,
    broadcastCursor,
    broadcastExecute
  };
}