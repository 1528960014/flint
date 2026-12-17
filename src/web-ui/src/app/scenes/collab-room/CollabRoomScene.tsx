import React from 'react';
import { CollabRoomWorkspace } from '@/features/collab-room';

const CollabRoomScene: React.FC = () => {
  return (
    <div
      data-openbitfun-scene="collab-room"
      data-openbitfun-part="root"
      style={{ width: '100%', height: '100%', minWidth: 0, minHeight: 0, display: 'flex' }}
    >
      <CollabRoomWorkspace />
    </div>
  );
};

export default CollabRoomScene;
