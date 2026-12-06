import React, { useState, useRef } from 'react';
import { View, Text, TextInput, TouchableOpacity, FlatList, KeyboardAvoidingView, StyleSheet, ActivityIndicator } from 'react-native';
import { useAIStore } from '../../stores/aiStore';
import { useNetworkStatus } from '../../hooks/useNetworkStatus';
import { colors } from '../../theme/colors';

function MessageBubble({ role, content }: { role: string; content: string }) {
  const isUser = role === 'user';
  const isSystem = role === 'system';
  return (
    <View style={[
      styles.bubble,
      isUser ? styles.bubbleUser : isSystem ? styles.bubbleSystem : styles.bubbleAssistant,
    ]}>
      <Text style={[
        styles.roleLabel,
        isUser && styles.roleLabelUser,
        isSystem && styles.roleLabelSystem,
      ]}>
        {isUser ? 'You' : isSystem ? 'System' : 'AI'}
      </Text>
      <Text style={[styles.messageText, isSystem && styles.systemText]} selectable>
        {content}
      </Text>
    </View>
  );
}

export function AIPanel() {
  const { messages, isStreaming, sendMessage, clearMessages, queueMessage, offlineQueue, model, provider } = useAIStore();
  const networkState = useNetworkStatus();
  const [input, setInput] = useState('');
  const flatListRef = useRef<FlatList>(null);

  const handleSend = async () => {
    const text = input.trim();
    if (!text || isStreaming) return;
    setInput('');
    if (networkState === 'offline') {
      queueMessage(text);
    } else {
      await sendMessage(text);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior="padding"
      keyboardVerticalOffset={100}
    >
      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>AI Chat</Text>
        <Text style={styles.headerSub}>{provider} / {model}</Text>
        {offlineQueue.length > 0 && (
          <Text style={styles.queueBadge}>{offlineQueue.length} queued</Text>
        )}
        <TouchableOpacity onPress={clearMessages} style={styles.clearBtn}>
          <Text style={styles.clearText}>Clear</Text>
        </TouchableOpacity>
      </View>

      {/* Messages */}
      <FlatList
        ref={flatListRef}
        data={messages}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <MessageBubble role={item.role} content={item.content} />}
        style={styles.messageList}
        contentContainerStyle={styles.messageContent}
        onContentSizeChange={() => flatListRef.current?.scrollToEnd({ animated: true })}
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <Text style={styles.emptyIcon}>{'🤖'}</Text>
            <Text style={styles.emptyTitle}>Vibe AI</Text>
            <Text style={styles.emptyDesc}>
              Ask questions, analyze code, or get help with security research.
            </Text>
          </View>
        }
      />

      {/* Streaming indicator */}
      {isStreaming && (
        <View style={styles.streamingBar}>
          <ActivityIndicator size="small" color={colors.mauve} />
          <Text style={styles.streamingText}>Thinking...</Text>
        </View>
      )}

      {/* Input */}
      <View style={styles.inputContainer}>
        <TextInput
          style={styles.input}
          value={input}
          onChangeText={setInput}
          placeholder="Ask the AI..."
          placeholderTextColor={colors.overlay0}
          multiline
          maxLength={4096}
          returnKeyType="send"
          blurOnSubmit={false}
          onSubmitEditing={handleSend}
        />
        <TouchableOpacity
          style={[styles.sendBtn, (!input.trim() || isStreaming) && styles.sendBtnDisabled]}
          onPress={handleSend}
          disabled={!input.trim() || isStreaming}
        >
          <Text style={styles.sendText}>{isStreaming ? '...' : '>'}</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.base,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: colors.mantle,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface0,
    gap: 8,
  },
  headerTitle: {
    color: colors.mauve,
    fontWeight: '700',
    fontSize: 14,
  },
  headerSub: {
    color: colors.subtext0,
    fontSize: 10,
    flex: 1,
  },
  clearBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  clearText: {
    color: colors.subtext0,
    fontSize: 12,
  },
  messageList: {
    flex: 1,
  },
  messageContent: {
    padding: 12,
    gap: 8,
  },
  bubble: {
    padding: 10,
    borderRadius: 8,
    maxWidth: '85%',
  },
  bubbleUser: {
    backgroundColor: colors.surface0,
    alignSelf: 'flex-end',
    borderBottomRightRadius: 2,
  },
  bubbleAssistant: {
    backgroundColor: colors.mantle,
    alignSelf: 'flex-start',
    borderBottomLeftRadius: 2,
    borderWidth: 1,
    borderColor: colors.surface0,
  },
  roleLabel: {
    color: colors.mauve,
    fontSize: 10,
    fontWeight: '700',
    marginBottom: 4,
  },
  roleLabelUser: {
    color: colors.blue,
  },
  messageText: {
    color: colors.text,
    fontSize: 13,
    lineHeight: 20,
  },
  streamingBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    backgroundColor: colors.mantle,
  },
  streamingText: {
    color: colors.mauve,
    fontSize: 11,
  },
  inputContainer: {
    flexDirection: 'row',
    padding: 8,
    backgroundColor: colors.mantle,
    borderTopWidth: 1,
    borderTopColor: colors.surface0,
    gap: 8,
    alignItems: 'flex-end',
  },
  input: {
    flex: 1,
    backgroundColor: colors.surface0,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    color: colors.text,
    fontSize: 14,
    maxHeight: 100,
    borderWidth: 1,
    borderColor: colors.surface1,
  },
  sendBtn: {
    backgroundColor: colors.mauve,
    borderRadius: 8,
    width: 40,
    height: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sendBtnDisabled: {
    opacity: 0.4,
  },
  sendText: {
    color: colors.crust,
    fontWeight: '700',
    fontSize: 16,
  },
  emptyState: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingTop: 60,
    gap: 8,
  },
  emptyIcon: {
    fontSize: 40,
    opacity: 0.3,
  },
  emptyTitle: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '600',
  },
  emptyDesc: {
    color: colors.subtext0,
    fontSize: 12,
    textAlign: 'center',
    maxWidth: 260,
  },
  bubbleSystem: {
    backgroundColor: colors.yellow + '15',
    alignSelf: 'center',
    borderWidth: 1,
    borderColor: colors.yellow + '30',
  },
  roleLabelSystem: {
    color: colors.yellow,
  },
  systemText: {
    color: colors.yellow,
    fontStyle: 'italic',
  },
  queueBadge: {
    color: colors.yellow,
    fontSize: 10,
    fontWeight: '700',
    backgroundColor: colors.yellow + '22',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: 'hidden',
  },
});
