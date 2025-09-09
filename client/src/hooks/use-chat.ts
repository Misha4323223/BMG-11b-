import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { User, MessageWithUser } from "@shared/schema";
import { apiRequest } from "@/lib/queryClient";
import { useWebSocket } from "./use-websocket";

export function useChat(chatType: "general" | "private" | "design" | "wholesale" = "general", userId?: string) {
  const [currentUserId, setCurrentUserId] = useState<string>();
  const queryClient = useQueryClient();

  // Получаем текущего авторизованного пользователя
  const { data: currentUser } = useQuery<User | null>({
    queryKey: ["/api/auth/me"],
    retry: false,
  });

  // Fetch users (for admin panels)
  const { data: users = [] } = useQuery<User[]>({
    queryKey: ["/api/users"],
    enabled: !!currentUser, // Только если пользователь авторизован
  });

  // Fetch messages with authentication
  const queryUserId = (chatType === "private") ? userId : undefined;
  const { data: messages = [], isLoading } = useQuery<MessageWithUser[]>({
    queryKey: ["/api/messages", chatType, queryUserId],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (chatType) params.append("chatType", chatType);
      if (userId && chatType === "private") params.append("userId", userId);
      
      const response = await fetch(`/api/messages?${params.toString()}`, {
        credentials: "include" // Важно: отправляем cookies для авторизации
      });
      if (!response.ok) throw new Error("Failed to fetch messages");
      return response.json();
    },
    enabled: !!currentUser, // Только если пользователь авторизован
    refetchInterval: 10000,
    refetchOnWindowFocus: false,
  });

  // Устанавливаем ID текущего пользователя из данных авторизации
  useEffect(() => {
    if (currentUser && !currentUserId) {
      setCurrentUserId(currentUser.id);
    }
  }, [currentUser, currentUserId]);

  const { sendMessage: sendWSMessage, socket } = useWebSocket(currentUserId);

  // Handle WebSocket message updates for streaming
  useEffect(() => {
    if (!socket) return;

    // Debounce for message updates to prevent race conditions
    let updateTimeouts: Map<string, NodeJS.Timeout> = new Map();

    const handleMessage = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data);
        console.log('📨 WebSocket message received:', data.type, data);
        
        if (data.type === "message_update") {
          // Update existing message in cache for streaming
          const messageUpdate = data.data;
          console.log('🔄 Updating message:', messageUpdate.id, messageUpdate.content);
          
          // Clear previous timeout for this message to debounce updates
          const existingTimeout = updateTimeouts.get(messageUpdate.id);
          if (existingTimeout) {
            clearTimeout(existingTimeout);
          }
          
          // Debounce updates with 50ms delay to prevent race conditions
          const timeout = setTimeout(() => {
            // Use EXACT SAME queryKey as the query above to match cache
            const cacheUserId = (chatType === "private") ? userId : undefined;
            console.log(`🔧 Cache update key: ["/api/messages", "${chatType}", ${cacheUserId}]`);
            
            queryClient.setQueryData<MessageWithUser[]>(["/api/messages", chatType, cacheUserId], (oldMessages) => {
              if (!oldMessages) return oldMessages;
              
              // Check if message exists in cache
              const messageExists = oldMessages.some(msg => msg.id === messageUpdate.id);
              
              if (!messageExists) {
                // Create placeholder for streaming message if it doesn't exist yet (race condition fix)
                console.log(`✨ Creating placeholder for streaming message: ${messageUpdate.id}`);
                const placeholder = {
                  id: messageUpdate.id,
                  content: messageUpdate.content || "",
                  userId: undefined,
                  isAI: true,
                  timestamp: new Date().toISOString(),
                  isTyping: true,
                  chatType: chatType,
                  privateChatUserId: cacheUserId,
                  attachments: messageUpdate.attachments || null,
                  attachmentTypes: messageUpdate.attachmentTypes || null,
                  attachmentNames: messageUpdate.attachmentNames || null,
                  originalImageUrl: null,
                  editPrompt: null,
                  user: null
                };
                return [...oldMessages, placeholder];
              }
              
              // Update existing message
              return oldMessages.map(msg => 
                msg.id === messageUpdate.id 
                  ? { 
                      ...msg, 
                      content: messageUpdate.content,
                      attachments: messageUpdate.attachments || msg.attachments,
                      attachmentTypes: messageUpdate.attachmentTypes || msg.attachmentTypes,
                      attachmentNames: messageUpdate.attachmentNames || msg.attachmentNames,
                      isTyping: messageUpdate.isComplete === true ? false : msg.isTyping
                    }
                  : msg
              );
            });
            
            updateTimeouts.delete(messageUpdate.id);
          }, 50);
          
          updateTimeouts.set(messageUpdate.id, timeout);
          
        } else if (data.type === "message") {
          // New message received - add to cache immediately
          console.log('💬 New message received');
          const newMessage = data.data;
          
          // Add to specific chat cache only - each chat is isolated
          const messageChatType = newMessage.chatType || "general";
          const messageUserId = (messageChatType === "private") ? newMessage.privateChatUserId : undefined;
          console.log(`🔧 New message cache key: ["/api/messages", "${messageChatType}", ${messageUserId}]`);
          
          queryClient.setQueryData<MessageWithUser[]>(["/api/messages", messageChatType, messageUserId], (oldMessages) => {
            if (!oldMessages) return [newMessage];
            
            // Strong duplicate check: check both ID and timestamp to prevent race conditions
            const exists = oldMessages.some(msg => 
              msg.id === newMessage.id || 
              (msg.content === newMessage.content && 
               msg.timestamp && newMessage.timestamp &&
               Math.abs(new Date(msg.timestamp).getTime() - new Date(newMessage.timestamp).getTime()) < 1000)
            );
            
            if (exists) {
              console.log(`🔍 Duplicate message detected: ${newMessage.id}, skipping`);
              return oldMessages;
            }
            
            return [...oldMessages, newMessage];
          });
        } else if (data.type === "client_created") {
          // New client created - invalidate client queries to refresh data
          console.log('👤 New client created:', data.data);
          queryClient.invalidateQueries({ queryKey: ["/api/clients"] });
        } else if (data.type === "client_updated") {
          // Client updated - invalidate client queries to refresh data  
          console.log('👤 Client updated:', data.data);
          queryClient.invalidateQueries({ queryKey: ["/api/clients"] });
        }
      } catch (error) {
        console.error('Error parsing WebSocket message:', error);
      }
    };

    socket.addEventListener('message', handleMessage);

    return () => {
      socket.removeEventListener('message', handleMessage);
      // Clear all pending timeouts
      updateTimeouts.forEach(timeout => clearTimeout(timeout));
      updateTimeouts.clear();
    };
  }, [socket, queryClient, chatType, userId]);

  // Send message mutation with optimistic updates
  const sendMessageMutation = useMutation({
    mutationFn: async (data: { 
      content: string; 
      userId: string; 
      isAiActive?: boolean; 
      chatType?: string; 
      privateChatUserId?: string;
      attachments?: any[];
      isDeepResearch?: boolean;
    }) => {
      const messageData: any = {
        content: data.content,
        userId: data.userId,
        isAI: false,
        isTyping: false,
        isAiActive: data.isAiActive,
        chatType: data.chatType || "general",
        privateChatUserId: data.privateChatUserId,
        isDeepResearch: data.isDeepResearch,
      };

      // Add file attachments if present
      if (data.attachments && data.attachments.length > 0) {
        messageData.attachments = data.attachments.map(file => file.url);
        messageData.attachmentTypes = data.attachments.map(file => file.mimetype);
        messageData.attachmentNames = data.attachments.map(file => file.originalName);
      }

      const response = await apiRequest("/api/messages", {
        method: "POST",
        body: JSON.stringify(messageData)
      });
      return response.json();
    },
    onMutate: async (variables) => {
      // Cancel outgoing refetches
      await queryClient.cancelQueries({ queryKey: ["/api/messages"] });

      // Create optimistic message
      const user = users.find(u => u.id === variables.userId);
      const optimisticMessage: MessageWithUser = {
        id: `temp-${Date.now()}`, // Temporary ID
        content: variables.content,
        userId: variables.userId,
        isAI: false,
        isTyping: false,
        chatType: variables.chatType || "general",
        privateChatUserId: variables.privateChatUserId || null,
        timestamp: new Date(),
        attachments: variables.attachments?.map(file => file.url) || null,
        attachmentTypes: variables.attachments?.map(file => file.mimetype) || null,
        attachmentNames: variables.attachments?.map(file => file.originalName) || null,
        originalImageUrl: null,
        editPrompt: null,
        user: user || undefined,
      };

      // Add optimistic update to cache
      const actualChatType = variables.chatType || "general";
      const actualUserId = variables.privateChatUserId;
      
      queryClient.setQueryData<MessageWithUser[]>(["/api/messages", actualChatType, actualUserId], (oldMessages) => {
        return [...(oldMessages || []), optimisticMessage];
      });

      return { optimisticMessage };
    },
    onSuccess: (newMessage, variables, context) => {
      // Replace optimistic message with real one
      const actualChatType = variables.chatType || "general";
      const actualUserId = variables.privateChatUserId;
      
      queryClient.setQueryData<MessageWithUser[]>(["/api/messages", actualChatType, actualUserId], (oldMessages) => {
        return (oldMessages || []).map(msg => 
          msg.id === context?.optimisticMessage.id ? newMessage : msg
        );
      });
    },
    onError: (error, variables, context) => {
      // Remove optimistic update on error
      const actualChatType = variables.chatType || "general";
      const actualUserId = variables.privateChatUserId;
      
      queryClient.setQueryData<MessageWithUser[]>(["/api/messages", actualChatType, actualUserId], (oldMessages) => {
        return (oldMessages || []).filter(msg => msg.id !== context?.optimisticMessage.id);
      });
    },
  });

  // WebSocket connection handling will be done through the useWebSocket hook

  const sendMessage = (content: string, userIdToSend?: string, isAiActive?: boolean, attachments?: any[], isDeepResearch?: boolean) => {
    // Используем текущего авторизованного пользователя
    const actualUserId = currentUser?.id;
    if (actualUserId) {
      sendMessageMutation.mutate({ 
        content, 
        userId: actualUserId, 
        isAiActive,
        chatType: chatType,
        privateChatUserId: userId,
        attachments: attachments,
        isDeepResearch: isDeepResearch
      });
    }
  };

  return {
    users,
    messages,
    sendMessage,
    isLoading,
    currentUserId,
  };
}
