import { describe, expect, it } from 'vitest';
import { buildNetworkSession, DESKTOP_SESSION } from './sessionContext';

const session = (info) => buildNetworkSession(info, () => {}, () => {});

describe('the permission to see people', () => {
  it('is on for the owner of the desktop app', () => {
    expect(DESKTOP_SESSION.permissions.people).toBe(true);
    expect(DESKTOP_SESSION.may('people')).toBe(true);
  });

  it('comes from the session info for a viewer', () => {
    expect(session({ role: 'viewer', permissions: { people: true } }).may('people')).toBe(true);
    expect(session({ role: 'viewer', permissions: { people: false } }).may('people')).toBe(false);
  });

  it('is off when the server says nothing about it', () => {
    const viewer = session({ role: 'viewer', permissions: { originals: true, image_search: true, places: true } });
    expect(viewer.permissions.people).toBe(false);
    expect(viewer.may('people')).toBe(false);
    expect(session({ role: 'viewer' }).may('people')).toBe(false);
  });

  it('is never refused to an owner', () => {
    expect(session({ role: 'owner' }).may('people')).toBe(true);
  });
});
