import { useMemo } from 'react';

import type { DriverRouteStop, DriverTask, Party, TaskDetail } from '@/api/types';
import { useMyRoutes } from '@/features/route/queries';
import { receiverPin, senderPin } from '@/features/route/routeRun';
import { pinOf, type LatLng } from '@/lib/geo';
import { useMyTasks } from './queries';

/** What the job screen can show before the job itself has been read. */
export interface JobInBrief extends Pick<
  TaskDetail,
  'id' | 'orderNo' | 'clientReference' | 'status' | 'sender' | 'receiver' | 'timeline' | 'chatUnread'
> {
  client: { name: string } | null;
}

export interface ListedJob {
  job: JobInBrief;
  /** False when this copy cannot say where the two ends are: a missing pin then means nothing. */
  pinsRead: boolean;
}

function party(
  from: Pick<Party, 'name' | 'phone' | 'line1' | 'area' | 'city'>,
  pin: LatLng | null,
): Party {
  return { ...from, email: null, postcode: null, lat: pin?.lat ?? null, lng: pin?.lng ?? null };
}

/**
 * The job put together from the jobs list and the route's stops.
 *
 * The list has the contacts. The stop has the pins, and is all there is for an order of a route
 * that came in while the app was open.
 */
export function listedJob(
  row: DriverTask | undefined,
  stop: DriverRouteStop | undefined,
): ListedJob | undefined {
  // Only newer servers send the pins with the list.
  const rowPins = row !== undefined && row.senderLat !== undefined;
  const from = rowPins ? pinOf(row.senderLat, row.senderLng) : stop ? senderPin(stop) : null;
  const to = rowPins ? pinOf(row.receiverLat, row.receiverLng) : stop ? receiverPin(stop) : null;

  if (row) {
    return {
      pinsRead: rowPins || stop !== undefined,
      job: {
        id: row.id,
        orderNo: row.orderNo,
        clientReference: row.clientReference ?? null,
        client: row.client,
        status: row.status,
        timeline: [],
        chatUnread: row.chatUnread,
        sender: {
          ...party(
            {
              name: row.senderName,
              phone: row.senderPhone,
              line1: row.senderLine1,
              area: row.senderArea,
              city: row.senderCity,
            },
            from,
          ),
          instructions: row.senderInstructions,
        },
        receiver: {
          ...party(
            {
              name: row.receiverName,
              phone: row.receiverPhone,
              line1: row.receiverLine1,
              area: row.receiverArea,
              city: row.receiverCity,
            },
            to,
          ),
          notes: row.receiverNotes,
        },
      },
    };
  }

  return (
    stop && {
      pinsRead: true,
      job: {
        id: stop.consignmentId,
        orderNo: stop.orderNo,
        clientReference: stop.clientReference,
        client: { name: stop.clientName },
        status: stop.status as TaskDetail['status'],
        timeline: [],
        sender: {
          ...party(
            {
              name: stop.sender.name ?? 'Sender',
              phone: null,
              line1: stop.sender.line1 ?? '',
              area: null,
              city: stop.sender.city ?? '',
            },
            from,
          ),
          instructions: null,
        },
        receiver: {
          ...party(
            {
              name: stop.receiverName ?? 'Receiver',
              phone: stop.receiverPhone,
              line1: stop.receiverLine1 ?? '',
              area: stop.receiverProvince,
              city: stop.receiverCity ?? '',
            },
            to,
          ),
          notes: null,
        },
      },
    }
  );
}

/**
 * The job as the driver's lists have it, with what is still waiting on this phone on top.
 *
 * Only what is in memory: the lists are read by their own screens.
 */
export function useListedJob(id: string | undefined): ListedJob | undefined {
  const { data: rows } = useMyTasks(false, false);
  const { data: routes } = useMyRoutes(false);
  return useMemo(
    () =>
      listedJob(
        rows?.find((t) => t.id === id),
        routes?.flatMap((r) => r.stops).find((s) => s.consignmentId === id),
      ),
    [rows, routes, id],
  );
}
