import React, { useEffect, useState } from 'react';
import { View, Text, FlatList, StyleSheet, ActivityIndicator, TouchableOpacity, Alert } from 'react-native';
import { api } from '@/services/api';
import { useRouter } from 'expo-router';
import { useAuth } from '@/context/AuthContext';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@react-native-vector-icons/ionicons';

export default function HomeScreen() {
  const [events, setEvents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const { signOut } = useAuth();
  const insets = useSafeAreaInsets();

  const router = useRouter();

  useEffect(() => {
    let active = true;

    (async () => {
      try {
        const data = await api('/events/');
        if (active) setEvents(data);
      } catch (error: any) {
        if (active) {
          Alert.alert('Error', 'Failed to load events. Please check your connection.');
          console.error('Failed to load events', error);
        }
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      const data = await api('/events/');
      setEvents(data);
    } catch (error: any) {
      Alert.alert('Error', 'Failed to refresh events. Please check your connection.');
      console.error('Failed to refresh events', error);
    } finally {
      setRefreshing(false);
    }
  };

  const handleLogout = async () => {

    await signOut();
  };

  return (
    <View style={styles.container}>
      <StatusBar style="dark" />
      <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
        <View style={styles.headerInner}>
          <Text style={styles.headerTitle} numberOfLines={1}>My Events</Text>
          <View style={styles.headerActions}>
            <TouchableOpacity
              onPress={() => router.push('/(main)/settings')}
              style={styles.iconBtn}
              accessibilityRole="button"
              accessibilityLabel="Settings"
            >
              <Ionicons name="settings-outline" size={22} color="#374151" />
            </TouchableOpacity>
            <TouchableOpacity onPress={handleLogout} style={styles.logoutBtn}>
              <Text style={styles.logoutText}>Logout</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>

      <View style={styles.headcountWrap}>
        <TouchableOpacity
          style={styles.headcountCard}
          onPress={() => router.push('/(main)/headcount')}
        >
          <View style={styles.headcountIcon}>
            <Ionicons name="people" size={22} color="#166534" />
          </View>
          <View style={styles.headcountText}>
            <Text style={styles.headcountTitle}>OBI&apos;s House</Text>
            {/* <Text style={styles.headcountSubtitle}>
              Count entries with unique wristband codes
            </Text> */}
          </View>
          <Ionicons name="chevron-forward" size={20} color="#9CA3AF" />
        </TouchableOpacity>
      </View>

      {loading ? (
        <ActivityIndicator size="large" color="#111827" style={{ marginTop: 40 }} />
      ) : events.length === 0 ? (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyText}>No events assigned to you yet.</Text>
          <Text style={styles.emptySubtext}>Contact your admin to get access.</Text>
        </View>
      ) : (
        <FlatList
          data={events}
          keyExtractor={(item) => item.id.toString()}
          contentContainerStyle={[styles.listContent, { paddingBottom: insets.bottom + 16 }]}
          refreshing={refreshing}
          onRefresh={onRefresh}
          renderItem={({ item }) => (
            <TouchableOpacity
              style={styles.card}
              onPress={() => router.push({ pathname: '/(main)/event/[id]', params: { id: item.id.toString() } })}
            >
              <Text style={styles.eventName}>{item.name}</Text>
              <Text style={styles.eventDate}>📅 {item.start_date} to {item.end_date}</Text>
              <Text style={styles.eventLocation}>📍 {item.location_text || 'Location TBD'}</Text>
            </TouchableOpacity>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F3F4F6' },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    backgroundColor: '#FFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E5E7EB'
  },
  headerInner: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    width: '100%',
    maxWidth: 720,
    alignSelf: 'center'
  },
  headerTitle: { flexShrink: 1, marginRight: 12, fontSize: 24, fontWeight: 'bold', color: '#111827' },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  iconBtn: { padding: 8 },
  logoutBtn: { padding: 8 },
  logoutText: { color: '#E55353', fontWeight: '600', fontSize: 16 },
  headcountWrap: {
    width: '100%',
    maxWidth: 720,
    alignSelf: 'center',
    paddingHorizontal: 16,
    paddingTop: 16
  },
  headcountCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: '#FFF',
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#D1FAE5',
    shadowColor: '#000',
    shadowOpacity: 0.05,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2
  },
  headcountIcon: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#DCFCE7',
    alignItems: 'center',
    justifyContent: 'center'
  },
  headcountText: { flex: 1 },
  headcountTitle: { fontSize: 16, fontWeight: '700', color: '#111827' },
  headcountSubtitle: { fontSize: 13, color: '#6B7280', marginTop: 2 },
  listContent: { padding: 16 },
  card: {
    backgroundColor: '#FFF',
    padding: 20,
    borderRadius: 12,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    width: '100%',
    maxWidth: 720,
    alignSelf: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.05,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2
  },
  eventName: { fontSize: 18, fontWeight: 'bold', color: '#111827', marginBottom: 8 },
  eventDate: { fontSize: 14, color: '#6B7280', marginBottom: 4 },
  eventLocation: { fontSize: 14, color: '#6B7280' },
  emptyContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, width: '100%', maxWidth: 720, alignSelf: 'center' },
  emptyText: { fontSize: 18, fontWeight: '600', color: '#6B7280', marginBottom: 8, textAlign: 'center' },
  emptySubtext: { fontSize: 14, color: '#9CA3AF', textAlign: 'center' },
});