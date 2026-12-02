/**
 * Reusable Room Detail Content Component
 *
 * Single source for room detail layout. Overview uses flex flow (Figma: Arrival/Departure
 * 2333:132; Arrival + Refused Service header 2333:835) — guest blocks, dividers, special
 * instructions, and the Assigned/Task card (Reassign row + divider when task exists + Task)
 * for every room type — vertically stacked, no screen-absolute positioning.
 */

import React, { useState, useRef, useMemo } from 'react';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRevealBelow } from '../../hooks/useRevealBelow';
import { colors } from '@/theme';
import { scaleX, ASSIGNED_TASK_CARD } from '../../constants/roomDetailStyles';
import { getRoomTypeConfig } from '../../constants/roomTypeConfigs';
import { resolveGuestSlots } from '../../utils/guestSlots';
import { ServiceExceptionPanel } from './ServiceExceptionPanel';
import RoomDetailHeader from './RoomDetailHeader';
import GuestInfoCard, { type GuestInfoCardCategory } from './GuestInfoCard';
import NotesSection from './NotesSection';
import LostAndFoundSection from './LostAndFoundSection';
import AssignedToSection from './AssignedToSection';
import TaskSection from './TaskSection';
import ChecklistSection from './ChecklistSection';
import RoomTicketsSection from './RoomTicketsSection';
import HistorySection from './HistorySection';
import { TabBar } from '@/components/ui/TabBar';
import type { RoomDetailScreenProps, DetailTab } from '../../types/roomDetail.types';
import type { RoomStatus } from '../../types/allRooms.types';

/** The four tabs, in the order Figma 1772-104 lists them. */
const DETAIL_TABS_ORDER: readonly DetailTab[] = ['Overview', 'Tickets', 'Checklist', 'History'];

/**
 * Gap between the tab row and the "Guest Info" heading.
 *
 * Was `303 - CONTENT_AREA.top`, i.e. the distance between two absolute `top`s
 * on a 440 frame. Both of those are gone, so it is now just a gap.
 */
const OVERVIEW_CONTENT_TOP_PADDING = 18 * scaleX;
const SECTION_DIVIDER = {
  height: 1,
  backgroundColor: '#c6c5c5',
  marginVertical: 12 * scaleX,
};
const ASSIGNED_TO_GAP = 30 * scaleX;
const CARD_TO_LOST_FOUND_GAP = 38 * scaleX;

function guestCategoryFromType(t: 'Arrival' | 'Departure' | 'Stayover' | 'Turndown'): GuestInfoCardCategory {
  return t;
}

export default function RoomDetailContent({
  roomId,
  roomNumber,
  roomCode,
  status,
  flagged = false,
  frontOfficeStatus,
  roomType,
  guests,
  specialInstructions,
  assignedTo,
  isAssigningStaff = false,
  tasks = [],
  notes = [],
  lostAndFoundItems,
  historyEvents = [],
  onBackPress,
  onStatusPress,
  onReassign,
  onAddNote,
  onAddTask,
  onSeeMoreTask,
  canDeleteItem,
  onDeleteNote,
  onDeleteTask,
  onAddLostAndFoundItem,
  onOpenLostAndFound,
  onOpenLostAndFoundItem,
  onDownloadHistoryReport,
  onResumePause,
  onReturnLaterElapsed,
  cleaning,
  onHeaderHeightChange,
  onClearRefuseService,
  serviceActions,
  departmentStatus,
  checklistContent,
  activity = { kind: 'none' },
  showWithLinenBadge = false,
  initialTab,
  tabRequest,
  departmentName,
}: RoomDetailScreenProps) {
  const config = useMemo(() => getRoomTypeConfig(roomType), [roomType]);
  const cardMinHeight = config.cardHeight * scaleX;

  const [activeTab, setActiveTab] = useState<DetailTab>(initialTab || 'Overview');
  /*
   * Sent back to a tab (the ticket form's Overview / Checklist / History):
   * follow it. Compared during render, not in an effect, so it lands in the
   * same frame.
   */
  const [seenTabRequest, setSeenTabRequest] = useState(tabRequest);
  if (tabRequest !== seenTabRequest) {
    setSeenTabRequest(tabRequest);
    if (initialTab) setActiveTab(initialTab);
  }
  const statusButtonRef = useRef<React.ComponentRef<typeof TouchableOpacity>>(null);

  /*
   * `status` is used directly. It used to be mirrored into state and synced back
   * with an effect, which only ever cost a second render — the screen owns the
   * status and every change already arrives as a new prop.
   */
  const currentStatus: RoomStatus = status;

  /*
   * Passed through, never defaulted.
   *
   * These used to be `?? (() => {})`. A no-op callback is indistinguishable
   * from a real one downstream, which cost two behaviours: the header could not
   * hide the status chevron when nothing opens (it drew an affordance that did
   * nothing), and its own `canGoBack()` fallback could never run, because the
   * header always saw a handler. Absent means absent.
   */

  /*
   * The VIP popover opens downward from a guest's VIP disc, always (as on the
   * room card): this scrolls the Overview to make room. Everything above the
   * scroll view — the header and the tabs — stays sharp.
   */
  const scrollRef = useRef<ScrollView>(null);
  const scrollYRef = useRef(0);
  const [scrollTop, setScrollTop] = useState(0);
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const vipReveal = useRevealBelow({
    scrollRef,
    scrollOffsetRef: scrollYRef,
    bottomBound: windowHeight - insets.bottom - 152 * scaleX,
    headerBottom: scrollTop,
  });

  const [isGeneratingReport, setIsGeneratingReport] = useState(false);

  const handleDownloadReport = async () => {
    if (isGeneratingReport || !onDownloadHistoryReport) return;
    try {
      setIsGeneratingReport(true);
      await onDownloadHistoryReport();
    } catch (error) {
      console.error('Error downloading report:', error);
      alert('Failed to generate report. Please try again.');
    } finally {
      setIsGeneratingReport(false);
    }
  };

  const guestBlocks = useMemo(
    () => resolveGuestSlots(roomType, guests, { fallbackSeed: roomId }),
    [roomType, guests, roomId]
  );

  // Always: the room's notes live in this card now (Figma 1772-104), and it
  // shows the Assign button when nobody is on the room.
  const showAssignedTaskCard = true;
  const showAssignedToHeading = showAssignedTaskCard;


  const handleTabPress = (tab: DetailTab) => {
    setActiveTab(tab);
  };

  return (
    <View style={styles.container}>
      <RoomDetailHeader
        roomNumber={roomNumber}
        roomCode={roomCode}
        status={currentStatus}
        onBackPress={onBackPress}
        onStatusPress={onStatusPress}
        statusButtonRef={statusButtonRef}
        activity={activity}
        onResumePause={onResumePause}
        onReturnLaterElapsed={onReturnLaterElapsed}
        cleaning={cleaning}
        onHeightChange={onHeaderHeightChange}
        departmentStatus={departmentStatus}
        onClearRefuseService={onClearRefuseService}
        flagged={flagged}
        frontOfficeLabel={frontOfficeStatus === 'Stayover' ? 'Stayover' : undefined}
        showWithLinenBadge={showWithLinenBadge}
      />

      {/*
        In the flow, under the header, rather than absolutely positioned at
        `top: 252`. Its rule is placed from a measurement — see `ui/TabBar`.
      */}
      <TabBar
        tabs={DETAIL_TABS_ORDER}
        activeTab={activeTab}
        onTabPress={handleTabPress}
        className="bg-surface-secondary px-xl pt-lg"
      />

      {activeTab === 'Checklist' ? (
        checklistContent ?? (roomId ? <ChecklistSection roomId={roomId} roomNumber={roomNumber} roomCode={roomCode} /> : null)
      ) : activeTab === 'Tickets' ? (
        <RoomTicketsSection
          roomId={roomId}
          roomNumber={roomNumber}
          departmentName={departmentName}
          onSubmit={(ticketData) => {
          }}
        />
      ) : (
        <ScrollView
          ref={scrollRef}
          style={styles.scrollView}
          contentContainerStyle={[
            styles.scrollContent,
            vipReveal.active && { paddingBottom: 200 * scaleX + vipReveal.extraBottom },
          ]}
          onScroll={(e) => {
            scrollYRef.current = e.nativeEvent.contentOffset.y;
          }}
          scrollEventThrottle={16}
          onLayout={(e) => {
            const node = e.currentTarget as unknown as View;
            node.measureInWindow((_x, y) => {
              if (Number.isFinite(y)) setScrollTop(y);
            });
          }}
          showsVerticalScrollIndicator={false}
        >
          {activeTab === 'Overview' && (
            <>
              <ServiceExceptionPanel activity={activity} {...serviceActions} />
              <View style={styles.overviewTop}>
                {guestBlocks.length > 0 && (
                  <>
                    <Text style={styles.guestInfoTitle}>Guest Info</Text>

                    {guestBlocks.map((block, index) => (
                      <React.Fragment key={`${block.slot.role}-${index}`}>
                        {index > 0 && <View style={styles.fullBleedDivider} />}
                        <GuestInfoCard
                          guest={block.guest}
                          category={guestCategoryFromType(block.slot.role)}
                          credits={cleaning?.credit}
                          roomNumber={roomNumber}
                          revealVip={vipReveal.reveal}
                          endVipReveal={vipReveal.end}
                          specialInstructions={
                            block.slot.showsSpecialInstructions
                              ? specialInstructions ?? undefined
                              : undefined
                          }
                        />
                      </React.Fragment>
                    ))}

                    <View style={styles.fullBleedDivider} />
                  </>
                )}

                {showAssignedToHeading ? (
                  <>
                    <Text style={styles.assignedToHeading}>Assigned to</Text>
                    <View style={{ height: ASSIGNED_TO_GAP }} />
                  </>
                ) : null}

                {showAssignedTaskCard ? (
                  <View style={[styles.assignedCard, { minHeight: cardMinHeight }]}>
                    <AssignedToSection
                      staff={assignedTo ?? null}
                      onReassignPress={onReassign}
                      isLoading={isAssigningStaff}
                    />

                    {/* Figma 1772-104: the notes, straight under the assignee. */}
                    <View style={styles.cardDivider} />
                    <NotesSection notes={notes} onAddPress={onAddNote} canDeleteNote={canDeleteItem} onDeleteNote={onDeleteNote} />

                    {tasks.length > 0 ? <View style={styles.cardDivider} /> : null}

                    {tasks.length > 0 ? (
                      <TaskSection
                        tasks={tasks}
                        onAddPress={onAddTask}
                        onSeeMorePress={onSeeMoreTask}
                        canDeleteTask={canDeleteItem}
                        onDeleteTask={onDeleteTask}
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>

              <View style={{ marginTop: CARD_TO_LOST_FOUND_GAP }}>
                <LostAndFoundSection
                  items={lostAndFoundItems}
                  onAddPress={onAddLostAndFoundItem}
                  onTitlePress={onOpenLostAndFound}
                  onItemPress={onOpenLostAndFoundItem ? (item) => onOpenLostAndFoundItem(item.id) : undefined}
                />
              </View>

            </>
          )}

          {activeTab === 'History' && (
            <HistorySection
              events={historyEvents}
              roomNumber={roomNumber}
              roomCode={roomCode}
              onDownloadReport={handleDownloadReport}
              isGeneratingReport={isGeneratingReport}
            />
          )}
          {activeTab !== 'Overview' && activeTab !== 'History' && (
            <View style={styles.placeholderContent}>
              <Text style={styles.placeholderText}>{activeTab} content coming soon</Text>
            </View>
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background.primary,
  },
  scrollView: {
    /*
     * No `marginTop`.
     *
     * It used to be `CONTENT_AREA.top * scaleX` — 285 design px, which was the
     * absolutely-positioned header (232) plus the absolutely-positioned tab row
     * (53). Both are in the flex flow now and occupy that space for real, so the
     * margin stacked on top of them and pushed the content ~255pt down the
     * screen. Same correction in `ChecklistSection` and `RoomTicketsSection`.
     */
    flex: 1,
  },
  scrollContent: {
    paddingTop: 0,
    paddingBottom: 200 * scaleX,
  },
  overviewTop: {
    paddingTop: OVERVIEW_CONTENT_TOP_PADDING,
  },
  guestInfoTitle: {
    fontSize: 15 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: 'bold',
    color: '#000000',
    marginBottom: 8 * scaleX,
    paddingHorizontal: 20 * scaleX,
  },
  fullBleedDivider: {
    height: SECTION_DIVIDER.height,
    backgroundColor: SECTION_DIVIDER.backgroundColor,
    width: '100%',
    marginVertical: SECTION_DIVIDER.marginVertical,
  },
  assignedToHeading: {
    fontSize: 15 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: 'bold',
    color: '#000000',
    paddingHorizontal: 20 * scaleX,
    marginTop: 4 * scaleX,
  },
  assignedCard: {
    alignSelf: 'center',
    width: ASSIGNED_TASK_CARD.width * scaleX,
    borderRadius: ASSIGNED_TASK_CARD.borderRadius * scaleX,
    backgroundColor: ASSIGNED_TASK_CARD.backgroundColor,
    borderWidth: ASSIGNED_TASK_CARD.borderWidth,
    borderColor: ASSIGNED_TASK_CARD.borderColor,
    paddingHorizontal: ASSIGNED_TASK_CARD.paddingHorizontal * scaleX,
    paddingVertical: ASSIGNED_TASK_CARD.paddingVertical * scaleX,
    overflow: 'hidden',
  },
  /** 1772:108 — nearly the card's full width, 2.8 in from each side. */
  cardDivider: {
    height: 1,
    backgroundColor: ASSIGNED_TASK_CARD.divider.backgroundColor,
    marginHorizontal: -(ASSIGNED_TASK_CARD.paddingHorizontal - 2.8) * scaleX,
    marginTop: 12 * scaleX,
    marginBottom: 12 * scaleX,
  },
  taskSection: {
    width: '100%',
  },
  taskTitle: {
    fontSize: 14 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: 'bold',
    color: '#000000',
    marginBottom: 8 * scaleX,
  },
  taskText: {
    fontSize: 13 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: '300',
    color: '#000000',
    lineHeight: 18 * scaleX,
  },
  hiddenMeasureText: {
    position: 'absolute',
    opacity: 0,
    zIndex: -1,
    width: ASSIGNED_TASK_CARD.width * scaleX - ASSIGNED_TASK_CARD.paddingHorizontal * 2 * scaleX,
    left: 0,
    top: 0,
  },
  seeMoreText: {
    fontSize: 13 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: '500',
    color: '#5a759d',
  },
  placeholderContent: {
    padding: 40 * scaleX,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 200 * scaleX,
  },
  placeholderText: {
    fontSize: 16 * scaleX,
    color: '#999',
  },
});
