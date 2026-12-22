import { createContext, useContext } from 'react';

// Whether People in photos is ready (the backend's status.people_ready) and this session may see people. False until
// both are so: while it is false, the full-size view shows nothing about people.
export const PeopleReadyContext = createContext(false);

export const usePeopleReady = () => useContext(PeopleReadyContext);
