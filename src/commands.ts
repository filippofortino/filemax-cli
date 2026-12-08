import { Login, Logout, OrgList, OrgSwitch, Whoami } from './commands/auth.js';
import { DropClose, DropCreate, DropList, DropShow } from './commands/drop.js';
import {
    DropLinkCreate,
    DropLinkDelete,
    DropLinkPause,
    DropLinkResume,
    DropLinkShow,
    DropLinkUnblock,
    DropLinkUpdate,
} from './commands/drop-link.js';
import {
    ReceivedBlock,
    ReceivedDelete,
    ReceivedDownload,
    ReceivedList,
    ReceivedShow,
} from './commands/received.js';
import { SecretCreate, SecretList, SecretRevoke } from './commands/secret.js';
import { Send } from './commands/send.js';
import {
    TransferDelete,
    TransferDownload,
    TransferExtend,
    TransferList,
    TransferNotify,
    TransferShow,
} from './commands/transfer.js';

export const COMMANDS = {
    login: Login,
    logout: Logout,
    whoami: Whoami,
    'org:list': OrgList,
    'org:switch': OrgSwitch,
    send: Send,
    'transfer:list': TransferList,
    'transfer:show': TransferShow,
    'transfer:download': TransferDownload,
    'transfer:extend': TransferExtend,
    'transfer:notify': TransferNotify,
    'transfer:delete': TransferDelete,
    'received:list': ReceivedList,
    'received:show': ReceivedShow,
    'received:download': ReceivedDownload,
    'received:delete': ReceivedDelete,
    'received:block': ReceivedBlock,
    'drop:list': DropList,
    'drop:show': DropShow,
    'drop:create': DropCreate,
    'drop:close': DropClose,
    'drop-link:show': DropLinkShow,
    'drop-link:create': DropLinkCreate,
    'drop-link:update': DropLinkUpdate,
    'drop-link:pause': DropLinkPause,
    'drop-link:resume': DropLinkResume,
    'drop-link:delete': DropLinkDelete,
    'drop-link:unblock': DropLinkUnblock,
    'secret:create': SecretCreate,
    'secret:list': SecretList,
    'secret:revoke': SecretRevoke,
};
