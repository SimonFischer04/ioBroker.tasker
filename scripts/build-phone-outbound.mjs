import { readFileSync, writeFileSync } from 'node:fs';

const file = relative => new URL(`../${relative}`, import.meta.url);
const read = relative => readFileSync(file(relative), 'utf8').trimEnd();
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const stamp = 1795910400000;
const dates = `<cdate>${stamp}</cdate><edate>${stamp}</edate>`;
const shared = read('tasker/outbound.java');

function renderTask(id, name, source) {
    return `  <Task sr="task${id}">
    ${dates}<id>${id}</id><nme>${name}</nme><pri>10</pri>
    <Action sr="act0" ve="7"><code>474</code><Str sr="arg0" ve="3">${escape(`${shared}\n\n${read(source)}`)}</Str><Str sr="arg1" ve="3"/><Int sr="arg2" val="0"/></Action>
  </Task>`;
}

const xml = `<TaskerData sr="" dvi="1" tv="6.6.18">
  <Project sr="proj0" ve="2">
    <cdate>${stamp}</cdate><name>ioBroker Outbound</name><tids>9021,9022</tids>
  </Project>
${renderTask(9021, 'ioBroker Send Event', 'tasker/send-event.java')}
${renderTask(9022, 'ioBroker Check In', 'tasker/check-in.java')}
</TaskerData>
`;

writeFileSync(file('admin/TaskerOutbound.prj.xml'), xml);
